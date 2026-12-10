/**
 * Runtime-level fixture on a `FakeBackend`: the real Runtime with a temporary state directory, a scripted subprocess for setup's
 * CLI probes, the backend's deterministic clock, and a record of every session the Runtime opens, the tools it gives each, its
 * system prompt, and every message it sends. Replaces the earlier host fixture (`host.ts`) for runtime-level specs.
 *
 * A session's turn stays open, as a real one does while the model works, until the spec ends it with `endTurn`; a turn the spec
 * scripted with `backend.script` runs as scripted instead.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { vi, type Mock } from 'vitest'
import { FakeBackend, type TurnScript } from '../../src/backend/fake.ts'
import type { HostTool, OutboundMessage, SessionHandle, SessionKey, SessionSpec, TaskInfo } from '../../src/backend/types.ts'
import { Runtime, type RuntimeOptions } from '../../src/app/runtime.ts'
import { apiHandler } from '../../src/app/http.ts'
import { Store } from '../../src/app/store.ts'
import { SettingsSchema } from '../../src/policy.ts'
import { feishuKind, feishuTrigger } from '../../src/sources/feishu.ts'
import { githubKind } from '../../src/sources/github.ts'
import { Commands } from '../../src/infra/commands.ts'
import { credentialHelper, workerGitConfig } from '../../src/infra/environment.ts'
import type { Subprocess } from '../../src/infra/subprocess.ts'
import type { Trigger } from '../../src/core/index.ts'
import { testMachine } from './deployment.ts'

export const MEMBER = 'ou_alice'
export const CHAT = 'oc_team'

/** Build a Feishu mention trigger from Alice in `oc_team`, using the digits in `id` as the timestamp offset in seconds. */
export function feishu(id: string, text: string, overrides: Record<string, unknown> = {}): Trigger {
  const at = String(Date.parse('2026-09-09T00:00:00Z') + Number(id.replace(/\D/g, '') || 0) * 1000)
  return feishuTrigger({ message_id: `om_${id}`, chat_id: CHAT, chat_type: 'group', sender_id: MEMBER, sender_type: 'user', content: text, create_time: at,
    mentions: [{ id: 'ou_bot' }], ...overrides }, 'ou_bot', 'cli_bot')!
}

/** `FakeBackend` whose unscripted turns stay open until `release`, as the earlier fixture's agents stayed running until a spec idled them. */
export class HeldBackend extends FakeBackend {
  private readonly queued = new Map<SessionKey, TurnScript[]>()
  private readonly turns = new Map<SessionKey, { script: TurnScript; release: () => void }>()
  /** What a held turn of `key` does besides waiting, such as the background tasks it starts. */
  held: (key: SessionKey) => Omit<TurnScript, 'gate'> = () => ({})
  override script(key: SessionKey, turns: TurnScript[]): void { this.queued.set(key, [...this.queued.get(key) ?? [], ...turns]) }
  override nextScript(key: SessionKey): TurnScript {
    const queued = this.queued.get(key)?.shift()
    if (queued) return queued
    const gate = Promise.withResolvers<void>()
    const script: TurnScript = { ...this.held(key), gate: gate.promise }
    this.turns.set(key, { script, release: () => { gate.resolve() } })
    return script
  }
  /** Ends the open turn of `key` the way `outcome` says (its text, result or exit); false when no turn of it is held open. */
  release(key: SessionKey, outcome: Omit<TurnScript, 'gate'> = {}): boolean {
    const held = this.turns.get(key)
    if (!held) return false
    this.turns.delete(key)
    Object.assign(held.script, outcome)
    held.release()
    return true
  }
  /** Whether a turn of `key` is held open. */
  holding(key: SessionKey): boolean { return this.turns.has(key) }
  /** The model of `key` starts a background task during its turn, which outlives the turn until `finishTask` or a stop. */
  startTask(key: SessionKey, task: { id: string; kind?: string; description?: string }): void {
    const tasks = (this.get(key) as unknown as { tasks: Map<string, TaskInfo> }).tasks
    const info: TaskInfo = { id: task.id, startedAt: this.now().toISOString(), ...task.kind ? { kind: task.kind } : {}, ...task.description ? { description: task.description } : {} }
    tasks.set(task.id, info)
    this.emit({ type: 'task', key, taskId: task.id, status: 'started', info })
  }
  /** The open turn of `key` takes the messages that wait for it into its history, as its next step does, without ending. */
  step(key: SessionKey): void { (this.get(key) as unknown as { consume(consumed: string[]): void }).consume([]) }
}

/** One message the Runtime sent to a session. `mode` is `inject` for a notice that does not wake the model. */
export interface Sent { sessionId: string; mode: 'queue' | 'steer' | 'inject'; id: string; text: string; label?: string }

/**
 * Records what the Runtime does with `backend`: the spec of each session it opens (`specs`, the last one per key, and `opened`, all),
 * the host tools it gives each (`tools`), and every message it sends (`deliveries`).
 */
export function recordBackend(backend: FakeBackend) {
  const tools = new Map<SessionKey, Map<string, HostTool>>()
  /** The handle of each session, with `interrupt` and `close` spied, as the Runtime got it. */
  const handles = new Map<SessionKey, SessionHandle & { interrupt: Mock<SessionHandle['interrupt']>; close: Mock<SessionHandle['close']> }>()
  const specs = new Map<SessionKey, SessionSpec>()
  const opened: SessionSpec[] = []
  const deliveries = vi.fn<(sent: Sent) => void>()
  const faults = new Map<string, { error: Error; times: number }>()
  /** Makes the next `times` messages of `mode` to `sessionId` fail with `error` (until cleared, by default); no `error` clears it. A failed message is not in `deliveries`. */
  const failSends = (sessionId: string, mode: Sent['mode'], error?: Error, times = Infinity) => {
    if (error) faults.set(`${sessionId}:${mode}`, { error, times }); else faults.delete(`${sessionId}:${mode}`)
  }
  const open = backend.open.bind(backend)
  const wrapped = new WeakSet<object>()
  vi.spyOn(backend, 'open').mockImplementation(async (spec, hostTools, signal) => {
    const handle = await open(spec, hostTools, signal)
    tools.set(spec.key, new Map(hostTools.map(tool => [tool.name, tool])))
    specs.set(spec.key, spec); opened.push(spec)
    if (!wrapped.has(handle)) {
      wrapped.add(handle)
      vi.spyOn(handle, 'interrupt'); vi.spyOn(handle, 'close')
      handles.set(spec.key, handle as never)
      const send = handle.send.bind(handle)
      handle.send = async (message: OutboundMessage) => {
        const { delivery } = message
        const fault = faults.get(`${spec.key}:${typeof delivery === 'object' ? 'inject' : delivery}`)
        if (fault && fault.times-- > 0) throw fault.error
        deliveries({ sessionId: spec.key, mode: typeof delivery === 'object' ? 'inject' : delivery, id: message.uuid, text: message.text,
          ...typeof delivery === 'object' ? { label: delivery.inject } : {} })
        return send(message)
      }
    }
    return handle
  })
  /** Runs a host tool of `sessionId` as the model would call it. */
  const runTool = async (sessionId: string, name: string, args: unknown) => {
    const tool = tools.get(sessionId)?.get(name)
    if (!tool) throw new Error(`Tool ${name} is not registered for ${sessionId}`)
    return await tool.execute(args, new AbortController().signal, sessionId) as Record<string, unknown>
  }
  /** Messages (not notices) sent to `sessionId`, each parsed as JSON where it is JSON. */
  const relays = (sessionId: string) => deliveries.mock.calls.map(([call]) => call).filter(call => call.sessionId === sessionId && call.mode !== 'inject')
    .map(call => { try { return JSON.parse(call.text) as Record<string, unknown> } catch { return { text: call.text } as Record<string, unknown> } })
  /** Notices injected into `sessionId`. */
  const injected = (sessionId: string) => deliveries.mock.calls.map(([call]) => call).filter(call => call.sessionId === sessionId && call.mode === 'inject')
  return { tools, handles, specs, opened, deliveries, runTool, relays, injected, failSends }
}

/** What setup's worker probes print, by argv (without the leading `env PATH=…`); an Error makes the command fail with its message. */
export type Answers = Record<string, string | Error>
/** A `Subprocess` that answers each command from `answers`; a prepare command (`sh -c`) waits for `hooks.prepare` while it is set. */
export function scriptedSubprocess(answers: () => Answers, hooks: { prepare?: Promise<void> } = {}) {
  return { spawn: vi.fn((spec: { argv: readonly string[] }) => {
    const argv = [...spec.argv]
    while (argv[0] === 'env' || /^[A-Z_]+=/.test(argv[0] ?? '')) argv.shift()
    const answer = answers()[argv.join(' ')] ?? ''
    const reader = (text: string) => ({ readFrom: () => ({ text, nextOffset: text.length, lossy: false }) })
    const exited = { exitCode: answer instanceof Error ? 1 : 0, signal: null }
    const done = argv[0] === 'sh' && hooks.prepare ? hooks.prepare.then(() => exited) : Promise.resolve(exited)
    return { done, terminate: () => {}, collected: { stdout: reader(answer instanceof Error ? '' : answer), stderr: reader(answer instanceof Error ? answer.message : '') } }
  }) }
}
/** The probes of a healthy setup in `directory`, with the agent's gh at `agent` and the Feishu bot's lark-cli at `bot`. */
export function setupAnswers(directory: string, agent: string, bot: string): Answers {
  return {
    [`git -C ${directory} rev-parse --show-toplevel`]: `${directory}\n`,
    [`git -C ${directory} remote get-url --push origin`]: 'https://github.com/acme/widgets.git\n',
    [`${agent} api user`]: '{"login":"agent-bot","id":7}',
    [`${agent} api repos/acme/widgets --jq {name: .full_name, push: .permissions.push}`]: '{"name":"acme/widgets","push":true}\n',
    [`${bot} auth status`]: JSON.stringify({ appId: 'cli_bot', brand: 'feishu', identities: { bot: { status: 'ready' } } }),
    [`${bot} config strict-mode`]: 'strict-mode: bot (source: profile)',
    [`${bot} api GET /open-apis/bot/v3/info --as bot --format ndjson`]: '{"bot":{"open_id":"ou_bot"},"code":0,"msg":"ok"}',
    ['git config -z --show-origin --get-all credential.https://github.com.helper']: `file:${workerGitConfig(directory)}\0${credentialHelper(agent)}\0`,
    ['git config -z --show-scope --get-regexp ^(credential\\..*|http\\..*extraheader)$']: `global\0credential.helper\n\0global\0credential.https://github.com.helper\n${credentialHelper(agent)}\0`,
  }
}
/** The host environment sessions take `SESSION_ENV` from in specs: fixed, and holding a key no session may receive. */
export const TEST_ENVIRONMENT: NodeJS.ProcessEnv = { PATH: '/usr/bin:/bin', HOME: '/home/tester', USER: 'tester', LANG: 'en_US.UTF-8', TMPDIR: '/tmp',
  ANTHROPIC_API_KEY: 'test-sk-not-a-key', GH_TOKEN: 'test-not-a-token', SHELL: '/bin/zsh' }
/** A silent logger whose calls a spec can inspect. */
type LogFn = Mock<(...args: unknown[]) => void>
export const quietLogger = (): { info: LogFn, warn: LogFn, error: LogFn } => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() })

/** A Runtime on `backend` with the fixture's defaults for what the options leave out. */
export function createRuntime(options: Pick<RuntimeOptions, 'backend' | 'subprocess' | 'machine'> & Partial<RuntimeOptions>): Runtime {
  return new Runtime({ models: () => ({ orchestrator: 'opus', worker: 'sonnet' }), restart: () => {}, logger: quietLogger(), environment: TEST_ENVIRONMENT, ...options })
}

/** Calls the management API as the panel does, through the same handler `ManagementServer` serves. */
export async function callApi(runtime: Runtime, method: string, path: string, json?: unknown) {
  let status = 0, text = ''
  const chunks = json === undefined ? [] : [Buffer.from(JSON.stringify(json))]
  const req = { method, url: `/orchestrator/api/${path}`, headers: { host: '127.0.0.1:3082', 'x-orchestrator-request': '1' }, async *[Symbol.asyncIterator]() { yield* chunks } }
  await apiHandler(runtime.httpHost())(req as never, { headersSent: false, writeHead: (code: number) => { status = code }, end: (data: string) => { text = data } } as never, 3082)
  return { status, body: JSON.parse(text) as Record<string, unknown> }
}

/**
 * A configured Runtime with GitHub and Feishu sources, allowed member Alice (`ou_alice`), listened chat `oc_team`, and `auto` eval mode.
 * @param seed - writes to the database before the Runtime opens it, such as records an earlier version stored.
 */
export async function startRuntime(seed?: (store: Store) => void, options: { backend?: FakeBackend } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'orchestrator-runtime-'))
  const AGENT = join(directory, 'agent-gh'), BOT = join(directory, 'lark-bot')
  const repository = { default_branch: 'master', permissions: { push: true } }
  vi.spyOn(Commands.prototype, 'gh').mockImplementation(async args => args[1] === 'user' ? { login: 'agent-bot' } : repository)
  vi.spyOn(Commands.prototype, 'lark').mockResolvedValue({ users: [{ member_id: MEMBER, name: 'Alice' }], has_more: false })
  vi.spyOn(Commands.prototype, 'git').mockResolvedValue('')
  vi.spyOn(Commands.prototype, 'run').mockResolvedValue('{"ok":true,"data":{}}')
  const answers = setupAnswers(directory, AGENT, BOT)
  const hooks: { prepare?: Promise<void> } = {}
  const subprocess = scriptedSubprocess(() => answers, hooks)
  const backend = options.backend ?? new HeldBackend()
  const recorded = recordBackend(backend)
  for (const cli of [AGENT, BOT]) writeFileSync(cli, '#!/bin/sh\n', { mode: 0o755 })
  const seeded = new Store(join(directory, 'orchestrator.sqlite'))
  const sources = { github: { enabled: true, config: { repository: 'acme/widgets', cli: AGENT } }, feishu: { enabled: true, config: { cli: BOT } } }
  seeded.saveSettings(SettingsSchema.parse({ ...seeded.settings(), sources }))
  seed?.(seeded)
  seeded.close()
  const restart: Mock<() => void> = vi.fn()
  const runtime = createRuntime({ backend, subprocess: subprocess as unknown as Subprocess, machine: testMachine({ stateDir: directory }), restart })
  await runtime.ready
  runtime.sources.register(feishuKind); runtime.sources.register(githubKind)
  const settings = runtime.store.settings()
  runtime.store.saveSettings({ ...settings, eval: { ...settings.eval, mode: 'auto' },
    policy: { ...settings.policy, sources: { feishu: { allowed: [{ id: MEMBER, name: 'Alice' }], syncChat: CHAT }, github: { allowed: [{ id: 'alice' }] } } },
    sources: { ...sources, feishu: { enabled: true, config: { cli: BOT, chats: [{ chatId: CHAT, listen: 'all' }], directMessages: true } } } })
  recorded.deliveries.mockClear()

  const candidates = () => recorded.relays(runtime.masterId).filter(item => item.kind === 'candidate').map(item => item.trigger_id)
  /** Route one decision with the main Session's orchestrator_route, answering its result; a refused one throws its reason. */
  async function route(item: Record<string, unknown>): Promise<Record<string, unknown>> {
    const { results } = await recorded.runTool(runtime.masterId, 'orchestrator_route', { decisions: [item] }) as { results: Record<string, unknown>[] }
    if (results[0]!.refused) throw new Error(String(results[0]!.refused))
    return results[0]!
  }
  async function acceptedTicket(trigger: Trigger) {
    runtime.receive(trigger)
    await runtime.idle()
    const result = await route({ kind: 'accept', trigger_id: trigger.id, title: `Fix ${trigger.id}`, worktree_name: 'fix-regression', acknowledgement: '收到，修复回归。' })
    await runtime.idle()
    const ticket = runtime.store.tickets.get((result.ticket as { ticket_id: string }).ticket_id)!
    return { trigger, ticket, sessionId: `worker-${ticket.id}` }
  }
  /** Ends the open turn of `sessionId` (see `HeldBackend.release`) and lets the Runtime react. */
  async function endTurn(sessionId: string, outcome: Omit<TurnScript, 'gate'> = {}) {
    if (!(backend instanceof HeldBackend) || !backend.release(sessionId, outcome)) throw new Error(`No turn of ${sessionId} is open`)
    await runtime.idle()
  }
  async function stop() { await runtime.stop(); vi.restoreAllMocks(); rmSync(directory, { recursive: true, force: true }) }
  return { runtime, backend, directory, ...recorded, candidates, route, acceptedTicket, endTurn, subprocess, hooks, answers, restart, stop,
    api: (method: string, path: string, json?: unknown) => callApi(runtime, method, path, json) }
}
export type Host = Awaited<ReturnType<typeof startRuntime>>
