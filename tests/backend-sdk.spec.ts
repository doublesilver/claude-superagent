/** Runs the shared backend contract against SdkBackend with a scripted stand-in for the SDK's `query`, and checks the options it passes. */
import { randomUUID } from 'node:crypto'
import { getEventListeners } from 'node:events'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import type { HookInput, Options, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { bashHook, SdkBackend } from '../src/backend/sdk.ts'
import type { QueryFn, SdkQuery } from '../src/backend/sdk.ts'
import type { TurnScript } from '../src/backend/fake.ts'
import { messageUuid, sessionUuid } from '../src/backend/ids.ts'
import { ROUTER_PROFILE, WORKER_PROFILE, cacheEnv, profileEnv, sessionCacheDir, sessionTmpDir, withBlockedCommands } from '../src/backend/profiles.ts'
import type { HostTool } from '../src/backend/types.ts'
import { describeBackendContract, specFor } from './fixtures/backend-contract.ts'

const asMessage = (message: object): SDKMessage => message as unknown as SDKMessage
const common = (sessionId: string) => ({ uuid: randomUUID(), session_id: sessionId })

/** Output side of a fake query: an unbounded async queue that can also fail or end. */
class Channel {
  private items: ({ value: SDKMessage } | { error: unknown } | { done: true })[] = []
  private waiter: (() => void) | undefined
  private push(item: Channel['items'][number]): void {
    this.items.push(item)
    this.waiter?.()
  }
  send(message: object): void { this.push({ value: asMessage(message) }) }
  fail(error: unknown): void { this.push({ error }) }
  end(): void { this.push({ done: true }) }
  iterator(): AsyncIterator<SDKMessage> {
    return {
      next: async () => {
        while (!this.items.length) await new Promise<void>(resolve => { this.waiter = resolve })
        const item = this.items[0]!
        if ('done' in item) return { done: true, value: undefined }
        this.items.shift()
        if ('error' in item) throw item.error
        return { done: false, value: item.value }
      },
    }
  }
}

/** Stand-in for one SDK `query()`: reads user messages, runs scripted turns and writes SDK messages the way the CLI does. */
class FakeQuery implements SdkQuery {
  readonly out = new Channel()
  private readonly running = new Set<string>()
  private inbox: SDKUserMessage[] = []
  private later: SDKUserMessage[] = []
  private state: 'idle' | 'running' = 'idle'
  private abort = new AbortController()
  private closed = false
  constructor(private readonly sdk: FakeSdk, private readonly sessionId: string, prompt: AsyncIterable<SDKUserMessage>) {
    this.out.send({ type: 'system', subtype: 'init', ...common(sessionId) })
    void this.read(prompt)
  }
  [Symbol.asyncIterator](): AsyncIterator<SDKMessage> { return this.out.iterator() }
  private async read(prompt: AsyncIterable<SDKUserMessage>): Promise<void> {
    for await (const message of prompt) {
      this.sdk.received.push(message)
      const text = typeof message.message.content === 'string' ? message.message.content : ''
      this.sdk.store(this.sessionId, { type: 'user', uuid: message.uuid ?? randomUUID(), message: { role: 'user', content: text } })
      if (message.shouldQuery === false) continue
      if (this.state === 'idle') {
        this.inbox.push(message)
        this.state = 'running'
        void this.drive()
      } else if (message.priority === 'later') this.later.push(message)
      else this.inbox.push(message)
    }
  }
  async interrupt(): Promise<undefined> {
    if (this.state === 'running') this.abort.abort()
    return undefined
  }
  async stopTask(taskId: string): Promise<void> {
    if (this.running.delete(taskId)) this.out.send({ type: 'system', subtype: 'task_notification', task_id: taskId, status: 'stopped', output_file: '', summary: '', ...common(this.sessionId) })
  }
  /** Ends a task that outlived its turn and returns the message the SDK would send for it. */
  finishTask(taskId: string): SDKMessage {
    this.running.delete(taskId)
    return asMessage({ type: 'system', subtype: 'task_notification', task_id: taskId, status: 'completed', output_file: '', summary: '', ...common(this.sessionId) })
  }
  close(): void {
    if (this.closed) return
    this.closed = true
    this.abort.abort()
    this.out.end()
  }
  private async drive(): Promise<void> {
    while (this.state === 'running' && !this.closed) {
      await this.turn(this.sdk.scripts.get(this.sessionId)?.shift() ?? {})
      if (this.closed || this.state !== 'running') return
      if (!this.later.length) break
      this.inbox = this.later
      this.later = []
    }
    this.state = 'idle'
  }
  private async turn(script: TurnScript): Promise<void> {
    const id = this.sessionId
    const consumed: string[] = []
    this.abort = new AbortController()
    const aborted = new Promise<void>(resolve => { this.abort.signal.addEventListener('abort', () => { resolve() }, { once: true }) })
    const take = () => { consumed.push(...this.inbox.splice(0).map(message => message.uuid!)) }
    const frame = (content: object[]) => this.out.send({ type: 'assistant', message: { role: 'assistant', content }, parent_tool_use_id: null,
      user_message_uuid: consumed.at(-1), user_message_uuids: [...consumed], ...common(id) })
    take()
    frame([])
    script.retries?.forEach((retry, index) => this.out.send({ type: 'system', subtype: 'api_retry', attempt: index + 1, max_retries: script.retries!.length,
      retry_delay_ms: retry.delayMs ?? 1000, error_status: retry.status ?? null, error: retry.error, ...common(id) }))
    for (const task of script.tasks ?? []) {
      this.running.add(task.id)
      this.out.send({ type: 'system', subtype: 'task_started', task_id: task.id, description: task.description ?? '', ...task.kind ? { task_type: task.kind } : {}, ...common(id) })
    }
    await Promise.race([script.gate ?? Promise.resolve(), aborted])
    if (this.closed) return
    take()
    if (script.exit) {
      this.out.fail(script.exit.spawnError ? Object.assign(new Error(`spawn claude ${script.exit.spawnError}`), { code: script.exit.spawnError })
        : new Error(`Claude Code process exited with code ${script.exit.code}`))
      return
    }
    const interrupted = this.abort.signal.aborted
    if (script.text && !interrupted) {
      this.sdk.store(id, { type: 'assistant', uuid: randomUUID(), message: { role: 'assistant', content: [{ type: 'text', text: script.text }] } })
      frame([{ type: 'text', text: script.text }])
    }
    for (const task of script.tasks ?? []) {
      if (task.afterTurn || !this.running.delete(task.id)) continue
      this.out.send({ type: 'system', subtype: 'task_notification', task_id: task.id, status: interrupted ? 'stopped' : task.end ?? 'completed', output_file: '', summary: '', ...common(id) })
    }
    const over = script.result ?? {}
    this.out.send({ type: 'result', subtype: over.subtype ?? (interrupted ? 'error_during_execution' : 'success'), is_error: over.isError ?? interrupted,
      result: over.text ?? script.text ?? '', ...over.errors ? { errors: over.errors } : { errors: [] }, total_cost_usd: over.costUsd ?? 0, modelUsage: over.modelUsage ?? {},
      num_turns: over.numTurns ?? 1, permission_denials: Array.from({ length: over.permissionDenials ?? 0 }, () => ({})), usage: {},
      user_message_uuids: [...consumed], queued_turn_count: this.later.length, duration_ms: 0, duration_api_ms: 0, stop_reason: null, ...common(id) })
  }
}
/** The scripted SDK: records what `query` was called with and what the host sent. */
class FakeSdk {
  readonly calls: { options: Options }[] = []
  readonly received: SDKUserMessage[] = []
  readonly scripts = new Map<string, TurnScript[]>()
  readonly queries = new Map<string, FakeQuery>()
  private readonly stored = new Map<string, { type: string; uuid: string; message: unknown }[]>()
  readonly query: QueryFn = ({ prompt, options }) => {
    this.calls.push({ options })
    const sessionId = (options.sessionId ?? options.resume)!
    const fake = new FakeQuery(this, sessionId, prompt)
    this.queries.set(sessionId, fake)
    return fake
  }
  store(sessionId: string, entry: { type: string; uuid: string; message: unknown }): void { this.stored.set(sessionId, [...this.stored.get(sessionId) ?? [], entry]) }
  readonly sessionInfo = async (sessionId: string) => this.stored.has(sessionId) ? { sessionId } : undefined
  readonly sessionMessages = async (sessionId: string) => this.stored.get(sessionId) ?? []
  backend(): SdkBackend { return new SdkBackend({ query: this.query, sessionInfo: this.sessionInfo, sessionMessages: this.sessionMessages }) }
}

describeBackendContract('SdkBackend', () => {
  const sdk = new FakeSdk()
  const backend = sdk.backend()
  return {
    backend,
    script: (key, turns) => { sdk.scripts.set(sessionUuid(key), [...sdk.scripts.get(sessionUuid(key)) ?? [], ...turns]) },
    // The contract checks the effect right after this call, so the message goes in synchronously instead of through the stream.
    finishTask: (key, taskId) => { backend.feed(key, sdk.queries.get(sessionUuid(key))!.finishTask(taskId)) },
    cleanup: () => backend.dispose(0),
  }
})

const KEY = 'worker-t1'
const echo: HostTool = { name: 'echo', description: 'echo', schema: z.object({ text: z.string() }), execute: async args => args }
const open = async (sdk: FakeSdk, spec = specFor(KEY), tools: HostTool[] = []) => {
  const backend = sdk.backend()
  const handle = await backend.open(spec, tools, new AbortController().signal)
  return { backend, handle, options: sdk.calls.at(-1)!.options }
}
const send = (handle: Awaited<ReturnType<typeof open>>['handle'], id: string, delivery: 'steer' | 'queue' | { inject: string }) =>
  handle.send({ uuid: messageUuid(KEY, id), text: `text ${id}`, delivery })

describe('SdkBackend options', () => {
  it('isolates settings, denies what is not allowed, and loads the host tools up front', async () => {
    const { options } = await open(new FakeSdk(), specFor(KEY), [echo])
    expect(options.settingSources).toEqual([])
    expect(options.permissionMode).toBe('dontAsk')
    expect(options.permissionPrompts).toBe('none')
    expect(options.tools).toEqual(WORKER_PROFILE.builtinTools)
    expect(options.allowedTools).toEqual(WORKER_PROFILE.allowedTools)
    expect(options.strictMcpConfig).toBe(true)
    const server = options.mcpServers!.sa as unknown as { type: string; name: string; alwaysLoad?: boolean; instance: unknown }
    expect(server).toMatchObject({ type: 'sdk', name: 'sa', alwaysLoad: true })
    expect(options.hooks?.PreToolUse?.[0]?.matcher).toBe('Bash')
  })
  it('gives the model an image result as MCP image content, and anything else as text', async () => {
    const image = { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' }
    const picture: HostTool = { name: 'picture', description: 'picture', schema: z.object({}), execute: async () => image }
    const { options } = await open(new FakeSdk(), specFor(KEY), [picture, echo])
    const server = options.mcpServers!.sa as unknown as { instance: { connect(transport: unknown): Promise<void> } }
    const [near, far] = InMemoryTransport.createLinkedPair()
    await server.instance.connect(far)
    const client = new Client({ name: 'test', version: '0' })
    await client.connect(near)
    try {
      expect((await client.callTool({ name: 'picture', arguments: {} })).content).toEqual([image])
      expect((await client.callTool({ name: 'echo', arguments: { text: 'hi' } })).content).toEqual([{ type: 'text', text: '{"text":"hi"}' }])
    } finally { await client.close() }
  })
  it('starts a new session with its id and resumes it once a message reached it', async () => {
    const sdk = new FakeSdk()
    const first = await open(sdk)
    expect(first.options).toMatchObject({ sessionId: sessionUuid(KEY), cwd: '/tmp/work', model: 'sonnet', additionalDirectories: ['/tmp/skills'], title: KEY })
    expect(first.options.resume).toBeUndefined()
    await send(first.handle, 'a', 'queue')
    await first.handle.whenIdle()
    await first.handle.close({ graceMs: 0 })
    const again = await first.backend.open(specFor(KEY), [], new AbortController().signal)
    expect(again.sessionId).toBe(sessionUuid(KEY))
    expect(sdk.calls.at(-1)!.options).toMatchObject({ resume: sessionUuid(KEY) })
    expect(sdk.calls.at(-1)!.options.sessionId).toBeUndefined()
    // a second backend in a new process finds the session on disk
    const fresh = await sdk.backend().open(specFor(KEY), [], new AbortController().signal)
    expect(fresh.sessionId).toBe(sessionUuid(KEY))
    expect(sdk.calls.at(-1)!.options.resume).toBe(sessionUuid(KEY))
  })
  it('replaces the system prompt for the router and appends to Claude Code for a worker', async () => {
    const router = await open(new FakeSdk(), { ...specFor('orchestrator-x'), role: 'orchestrator', systemPrompt: { mode: 'replace', text: 'route', revision: 2 } })
    expect(router.options.systemPrompt).toEqual({ type: 'custom', prompt: 'route', snapshot: false })
    const worker = await open(new FakeSdk(), { ...specFor(KEY), effort: 'high' })
    expect(worker.options.systemPrompt).toEqual({ type: 'preset', preset: 'claude_code', append: 'p', snapshot: false })
    expect(worker.options.effort).toBe('high')
  })
  it('replaces the child environment instead of inheriting process.env', async () => {
    process.env.SUPERAGENT_SDK_SPEC_PROBE = 'from-host'
    try {
      const { options } = await open(new FakeSdk(), { ...specFor(KEY), env: { PATH: '/bin', HOME: '/home/agent' } })
      // NEW-2: npm, pip and Yarn caches go to the session's own writable cache directory.
      expect(options.env).toEqual({ PATH: '/bin', HOME: '/home/agent', ...profileEnv(WORKER_PROFILE), ...cacheEnv(sessionCacheDir(KEY)),
        CLAUDE_CODE_TMPDIR: sessionTmpDir(KEY, '') })
      expect(options.env).not.toHaveProperty('SUPERAGENT_SDK_SPEC_PROBE')
      expect(options.env).not.toHaveProperty('ANTHROPIC_API_KEY')
    } finally { delete process.env.SUPERAGENT_SDK_SPEC_PROBE }
  })
  it('passes a credential only when the spec carries it', async () => {
    const { options } = await open(new FakeSdk(), { ...specFor(KEY), env: { ANTHROPIC_API_KEY: 'placeholder-from-spec' } })
    expect(options.env?.ANTHROPIC_API_KEY).toBe('placeholder-from-spec')
  })
  it('keeps background tasks off for the router through its environment', async () => {
    const { options } = await open(new FakeSdk(), { ...specFor('orchestrator-x'), role: 'orchestrator', profile: ROUTER_PROFILE })
    expect(options.env).toMatchObject({ CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1', BASH_DEFAULT_TIMEOUT_MS: '5000' })
  })
})

describe('SdkBackend messages and results', () => {
  it('sends a queued message to a running turn with priority later, and an inject without waking the model', async () => {
    const sdk = new FakeSdk()
    let release!: () => void
    sdk.scripts.set(sessionUuid(KEY), [{ gate: new Promise<void>(resolve => { release = resolve }), text: 'one' }, { text: 'two' }])
    const { handle } = await open(sdk)
    await send(handle, 'a', 'queue')
    await send(handle, 'b', 'queue')
    await send(handle, 'c', { inject: 'note' })
    await send(handle, 'd', 'steer')
    release()
    await handle.whenIdle()
    await new Promise(resolve => setTimeout(resolve, 0))
    const byId = (id: string) => sdk.received.find(message => message.uuid === messageUuid(KEY, id))!
    expect(byId('a').priority).toBeUndefined()
    expect(byId('b').priority).toBe('later')
    expect(byId('c').shouldQuery).toBe(false)
    expect(byId('d').priority).toBeUndefined()
  })
  it('reports cost, usage, turn count, permission denials and the failure text of a result', async () => {
    const sdk = new FakeSdk()
    sdk.scripts.set(sessionUuid(KEY), [{ text: 'x', result: { costUsd: 0.25, numTurns: 3, permissionDenials: 2, modelUsage: { sonnet: { inputTokens: 5 } } } },
      { result: { subtype: 'error_during_execution', isError: true, errors: ['boom'] } }])
    const { backend, handle } = await open(sdk)
    const events: Parameters<Parameters<typeof backend.on>[0]>[0][] = []
    backend.on(event => { events.push(event) })
    await send(handle, 'a', 'queue')
    await handle.whenIdle()
    await send(handle, 'b', 'queue')
    await handle.whenIdle()
    const results = events.flatMap(event => event.type === 'turn-ended' ? [event.result] : [])
    expect(results[0]).toMatchObject({ subtype: 'success', isError: false, costUsd: 0.25, numTurns: 3, permissionDenials: 2, modelUsage: { sonnet: { inputTokens: 5 } } })
    expect(results[1]).toMatchObject({ subtype: 'error_during_execution', isError: true, errors: ['boom'] })
  })
  it('goes idle after a result that names no consumed messages, keeping only a message queued for the next turn', async () => {
    const silent: SdkQuery = { [Symbol.asyncIterator]: () => ({ next: () => new Promise<IteratorResult<SDKMessage>>(() => {}) }),
      interrupt: async () => undefined, stopTask: async () => {}, close: () => {} }
    const backend = new SdkBackend({ query: () => silent, sessionInfo: async () => undefined })
    const handle = await backend.open(specFor(KEY), [], new AbortController().signal)
    const result = (id: string) => asMessage({ type: 'result', subtype: 'success', is_error: false, result: id, total_cost_usd: 0, modelUsage: {}, num_turns: 1,
      permission_denials: [], usage: {}, duration_ms: 0, duration_api_ms: 0, stop_reason: null, ...common(id) })
    await send(handle, 'a', 'queue')
    await send(handle, 'b', 'queue')
    backend.feed(KEY, result('first'))
    // 'b' went in with priority later while the first turn ran, so the turn that follows takes it.
    expect(handle.status()).toBe('running')
    backend.feed(KEY, result('second'))
    expect(handle.status()).toBe('idle')
    await expect(handle.whenIdle()).resolves.toBeUndefined()
  })
  it('ends the session as a budget hold on a rejected rate_limit_event, with the reset time, and carries a failed result\'s assistant error and status', async () => {
    let closed = 0
    const silent: SdkQuery = { [Symbol.asyncIterator]: () => ({ next: () => new Promise<IteratorResult<SDKMessage>>(() => {}) }),
      interrupt: async () => undefined, stopTask: async () => {}, close: () => { closed++ } }
    const backend = new SdkBackend({ query: () => silent, sessionInfo: async () => undefined })
    const events: Parameters<Parameters<typeof backend.on>[0]>[0][] = []
    backend.on(event => { events.push(event) })
    const handle = await backend.open(specFor(KEY), [], new AbortController().signal)
    await send(handle, 'a', 'queue')
    backend.feed(KEY, asMessage({ type: 'assistant', parent_tool_use_id: null, error: 'rate_limit', message: { content: [{ type: 'text', text: 'API Error: Rate limited' }] }, ...common('s') }))
    backend.feed(KEY, asMessage({ type: 'result', subtype: 'success', is_error: true, result: 'API Error: Rate limited', api_error_status: 429, total_cost_usd: 0,
      modelUsage: {}, num_turns: 1, permission_denials: [], usage: {}, ...common('s') }))
    expect(events.find(event => event.type === 'turn-ended')).toMatchObject({ result: { assistantError: 'rate_limit', status: 429 } })
    backend.feed(KEY, asMessage({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed' }, ...common('s') }))
    expect(handle.status()).toBe('idle')
    backend.feed(KEY, asMessage({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 1797213600 }, ...common('s') }))
    expect(handle.status()).toBe('closed')
    expect(closed).toBe(1)
    expect(events.at(-1)).toMatchObject({ type: 'exited', key: KEY, error: { class: 'budget-hold', code: 'usage_limit', resetsAt: '2026-12-14T02:00:00.000Z' } })
  })
  it('ties the signal to the start only: aborting it later closes nothing and leaves no listener', async () => {
    const sdk = new FakeSdk()
    const backend = sdk.backend()
    const lifetime = new AbortController()
    for (let round = 0; round < 5; round++) {
      const handle = await backend.open(specFor(KEY), [], lifetime.signal)
      if (round < 4) await handle.close({ graceMs: 0 })
    }
    expect(getEventListeners(lifetime.signal, 'abort')).toHaveLength(0)
    lifetime.abort()
    expect(backend.get(KEY)?.status()).toBe('idle')
    const aborted = new AbortController()
    aborted.abort()
    const late = await backend.open(specFor('worker-late'), [], aborted.signal)
    expect(late.status()).toBe('closed')
  })
  it('does not treat a background task of a subagent or an ambient task as the session\'s own', async () => {
    const sdk = new FakeSdk()
    const { backend, handle } = await open(sdk)
    backend.feed(KEY, asMessage({ type: 'system', subtype: 'task_started', task_id: 'quiet', description: 'x', ambient: true, ...common('s') }))
    backend.feed(KEY, asMessage({ type: 'assistant', parent_tool_use_id: 'tool', message: { content: [{ type: 'text', text: 'sub' }] }, ...common('s') }))
    expect(handle.runningTasks()).toEqual([])
    expect(handle.lastAssistantText()).toBe('')
    expect(handle.status()).toBe('idle')
  })
})

describe('bashHook', () => {
  const run = (profile: typeof WORKER_PROFILE, tool_input: unknown, tool_name = 'Bash') =>
    bashHook(profile)({ hook_event_name: 'PreToolUse', tool_name, tool_input } as unknown as HookInput, undefined, { signal: new AbortController().signal })
  const decision = (output: Awaited<ReturnType<typeof run>>) => (output as { hookSpecificOutput?: { permissionDecision?: string; updatedInput?: { timeout?: number } } }).hookSpecificOutput
  it('caps a foreground command without a timeout or with a longer one at the profile cap', async () => {
    expect(decision(await run(WORKER_PROFILE, { command: 'ls' }))).toMatchObject({ permissionDecision: 'allow', updatedInput: { command: 'ls', timeout: 5000 } })
    expect(decision(await run(WORKER_PROFILE, { command: 'ls', timeout: 600000 }))?.updatedInput?.timeout).toBe(5000)
  })
  it('leaves a shorter timeout, a background command and other tools alone', async () => {
    expect(await run(WORKER_PROFILE, { command: 'ls', timeout: 3000 })).toEqual({})
    expect(await run(WORKER_PROFILE, { command: 'make', run_in_background: true })).toEqual({})
    expect(await run(WORKER_PROFILE, { file_path: '/x' }, 'Read')).toEqual({})
  })
  it('refuses sleep and a long wait for the router only', async () => {
    expect(decision(await run(ROUTER_PROFILE, { command: 'echo hi; sleep 5' }))?.permissionDecision).toBe('deny')
    expect(decision(await run(ROUTER_PROFILE, { command: 'ls', timeout: 40000 }))?.permissionDecision).toBe('deny')
    expect(decision(await run(ROUTER_PROFILE, { command: 'ls' }))?.permissionDecision).toBe('allow')
    expect(decision(await run(WORKER_PROFILE, { command: 'sleep 5' }))?.permissionDecision).toBe('allow')
  })
  it('refuses a blocked command even though the hook would otherwise allow it', async () => {
    const profile = withBlockedCommands(WORKER_PROFILE, ['git'])
    expect(decision(await run(profile, { command: 'cd x && git push' }))?.permissionDecision).toBe('deny')
    expect(decision(await run(profile, { command: 'echo gitignore' }))?.permissionDecision).toBe('allow')
  })
})
