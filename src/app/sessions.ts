/** Lifecycle, prompt/skill/tool binding, message delivery, and model retry tracking for orchestrator and worker Claude sessions. */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { profileEnv, profileFor, roleOptions, withBlockedCommands } from '../backend/profiles.ts'
import type { ClaudeBackend, HostTool, SessionHandle, SessionSpec } from '../backend/types.ts'
import { key, liveTicket, type Ticket } from '../core/index.ts'
import { mandateInstructions, ticketOfSession } from '../executor/claude.ts'
import type { HealthEntry } from '../infra/health.ts'
import { KV } from '../kv.ts'
import { policyVersion } from '../policy.ts'
import { SessionDelivery, promptedUuid, type Unconsumed } from './delivery.ts'
import { Later, type Effects } from './effects.ts'
import type { Variable } from './execution-environment.ts'
import { SKILL_PREFIX, type PromptVersion, type Prompts } from './prompts.ts'
import { BudgetHold, RetryHealth } from './retry-health.ts'
import { resolveRoleModel } from './role-models.ts'
import { bundledSkills } from './skill-files.ts'
import type { Store } from './store.ts'

/** How long an idle session that restarts for a new prompt revision may take to close. */
const RESTART_GRACE_MS = 5000

/** Host dependencies used by `Sessions`. */
export interface SessionsHost {
  /** The Claude backend every session runs on. */
  readonly backend: ClaudeBackend
  readonly store: Pick<Store, 'tickets' | 'settings' | 'get' | 'set' | 'delete' | 'keys'>
  readonly prompts: Pick<Prompts, 'current' | 'version' | 'compose' | 'skills'>
  readonly effects: Pick<Effects, 'enqueue' | 'handle' | 'idle' | 'pending'>
  /** The `models` health entry, which reports managed sessions waiting on the model API's retries. */
  readonly health: HealthEntry
  readonly masterId: string
  readonly lifetime: AbortSignal
  /** The state directory, under which each prompt revision's skills are written (`skills/r<revision>`). */
  readonly stateDir: string
  closing(): boolean
  /** The machine configuration's default models (`models.orchestrator`, `models.worker`), read on each session start. */
  models(): { orchestrator: string; worker: string }
  /** The complete child environment of a session of `role` (an allowlist; the profile's own variables are added). */
  env(role: 'orchestrator' | 'worker', ticket?: Ticket): Record<string, string>
  /** Execution environment variables for `ticket`, rendered into its worker's system prompt. */
  environment(ticket: Ticket): Variable[]
  /** Tools to expose to the main session (`ticket === undefined`) or to `ticket`'s worker session `key`. */
  tools(key: string, ticket?: Ticket): HostTool[]
}

/** What `ensure` was last called with for a session, kept so a session that ended or went stale can start again. */
interface Known { cwd: string; title: string; role: 'orchestrator' | 'worker'; revision: number; policy: string }

/**
 * Creates and binds orchestrator and worker Claude sessions on a `ClaudeBackend`: role model and effort, the system prompt of the
 * current prompt revision, that revision's skills as files, the role's tool profile, and the host tools.
 * `Runtime`, the executor, `MasterAssessor`, `Settings`, and management routes/tools use it to ensure sessions, deliver
 * deduplicated messages via `SessionDelivery`, and process ordered `relay` and `notice` effects.
 * Feeds backend events into `RetryHealth` to report model API retries on the `models` `HealthEntry`, and durably records which
 * prompt revisions each session has started under in `Store` (`KV.sessions.prompts`) to authorize prompt version reads.
 * A prompt revision (and, for the main Session, the Policy version) binds when a process starts: a saved prompt or Policy reaches an idle session when its next message restarts it,
 * while a running turn keeps the revision it started with.
 */
export class Sessions {
  private readonly deliveries: SessionDelivery
  private readonly retryHealth = new RetryHealth()
  private readonly known = new Map<string, Known>()
  private readonly starting = new Map<string, Promise<SessionHandle>>()
  private unsubscribe: (() => void) | undefined
  private unhold: (() => void) | undefined
  /** The hold on all Claude work while the subscription's usage limit is reached; a session that ends on the limit starts it. */
  readonly hold = new BudgetHold()
  /** Registers ordered `relay` and `notice` effect handlers that deliver to the main session. */
  constructor(private readonly host: SessionsHost) {
    this.deliveries = new SessionDelivery(host.backend, host.store)
    // Deliver relays and notices to the main session in the order they were queued; relays wait out a usage limit hold.
    host.effects.handle('relay', ({ text }, requestId) => this.prompt(host.masterId, requestId, text, 'steer'),
      { ordered: true, limit: () => this.hold.active() ? 0 : 1 })
    host.effects.handle('notice', ({ value, summary }, name) => this.inject(name, value, summary), { ordered: true })
  }
  /** Subscribes to backend events so session ids and usage are recorded and model API retries are reflected in health. Call once at startup. */
  install(): void {
    const { store } = this.host
    this.unsubscribe?.()
    this.unsubscribe = this.host.backend.on(event => {
      if (event.type === 'started') store.set(KV.sessions.claude(event.key), event.sessionId)
      else if (event.type === 'turn-ended') store.set(KV.sessions.usage(event.key), { costUsd: event.result.costUsd, modelUsage: event.result.modelUsage, at: new Date().toISOString() })
      this.retryHealth.observe(event)
      if (event.type === 'exited' && event.error?.class === 'budget-hold') this.hold.start(event.error.resetsAt)
      // A relay the main Session's process was sent and never took is not in the conversation it resumes: it is relayed again.
      if (event.type === 'exited' && event.key === this.host.masterId && !this.host.closing()) {
        for (const message of this.deliveries.unconsumed(event.key)) this.relay(message.requestId, message.text)
      }
      if (event.type === 'api-retry' || event.type === 'assistant-text' || event.type === 'turn-started' || event.type === 'turn-ended' || event.type === 'exited') this.updateModelHealth()
    })
    this.unhold?.()
    this.unhold = this.hold.onChange(ended => {
      // Kept in the store, so a restart during the hold does not start sessions straight into the limit again.
      const until = this.hold.endsAt()
      if (until) store.set(KV.sessions.hold, until)
      else store.delete(KV.sessions.hold)
      this.updateModelHealth()
      // The limit may have ended the main Session's turn too, and held what was relayed to it meanwhile, so it is woken.
      if (ended) this.relay(`usage-limit-reset:${ended}`, `The subscription usage limit that held all work until ${ended} has reset. `
        + 'Launches, Input deliveries and relays go on again, and the workers it stopped continue. Pick up anything it cut short.')
    })
    const saved = store.get(KV.sessions.hold)
    if (saved) this.hold.restore(saved)
    if (saved && !this.hold.active()) store.delete(KV.sessions.hold)
  }
  /**
   * Returns the live session `id`, or starts it (resuming a Claude session of that key, if any) in workspace `cwd` with the role's
   * model and effort, the current prompt revision and its skills, the role's tool profile and the host tools. A live session is
   * returned as it is, whatever prompt revision it started with. `title` names it.
   */
  async ensure(id: string, cwd: string, title: string, role: 'orchestrator' | 'worker'): Promise<SessionHandle> {
    const live = this.host.backend.get(id)
    if (live && live.status() !== 'closed') {
      const known = this.known.get(id)
      this.known.set(id, { cwd, title, role, revision: known?.revision ?? this.host.prompts.current().revision,
        policy: known?.policy ?? policyVersion(this.host.store.settings()) })
      return live
    }
    let start = this.starting.get(id)
    if (!start) {
      start = this.start(id, cwd, title, role).finally(() => { this.starting.delete(id) })
      this.starting.set(id, start)
    }
    return start
  }
  private async start(id: string, cwd: string, title: string, role: 'orchestrator' | 'worker'): Promise<SessionHandle> {
    const { backend, store, prompts } = this.host
    const settings = store.settings()
    const ticket = role === 'worker' ? this.ticketOf(id) : undefined
    if (role === 'worker' && !ticket) throw new Error(`No ticket for worker session ${id}`)
    const selection = resolveRoleModel(role === 'orchestrator' ? settings.eval.model : settings.executor.model, this.host.models()[role])
    const version = prompts.current()
    const policy = policyVersion(settings)
    const skillsDir = this.writeSkills(version)
    this.bind(id, version.revision)
    const profile = role === 'worker' ? withBlockedCommands(profileFor(role), settings.executor.blockedCommands) : profileFor(role)
    // Never fall back to the state directory: a session may write its working directory.
    if (!cwd) throw new Error(`No working directory for session ${id}`)
    const spec: SessionSpec = { key: id, role, cwd, title, model: selection.model, ...selection.effort ? { effort: selection.effort } : {},
      systemPrompt: { mode: roleOptions(role).systemPromptMode, text: this.systemPrompt(version, role, ticket), revision: version.revision },
      skillsDir, env: { ...this.host.env(role, ticket), ...profileEnv(profile) }, profile }
    const handle = await backend.open(spec, this.host.tools(id, ticket).map(tool => this.hostTool(tool, ticket?.id)), this.host.lifetime)
    this.known.set(id, { cwd, title, role, revision: version.revision, policy })
    return handle
  }
  /** Returns whether `sessionId` already holds the message delivered under `requestId`. */
  async holds(sessionId: string, requestId: string): Promise<boolean> {
    return this.deliveries.holds(sessionId, requestId)
  }
  /**
   * Deliver a message once per request id: to the next turn, the current one, or `inject`ed with its label without waking the
   * model. A session that ended is started again; an idle one that started under an older prompt revision, or (the main Session)
   * under another Policy version, restarts first, so the message meets the current prompt.
   */
  async prompt(sessionId: string, requestId: string, text: string, mode: 'queue' | 'steer' | { inject: string }, authorize?: () => void,
    accepted?: () => void): Promise<void> {
    // A session started now would only hit the usage limit again.
    if (this.hold.active()) throw new Later(`The usage limit holds Claude work until ${this.hold.endsAt()}`)
    await this.deliveries.send({ key: sessionId, open: () => this.reach(sessionId, typeof mode === 'object') }, requestId, text, mode, this.host.lifetime,
      authorize, accepted)
  }
  /** Hands out, once, what the last process of `sessionId` was sent and ended without taking into its history, to be sent again. */
  unconsumed(sessionId: string): Unconsumed[] { return this.deliveries.unconsumed(sessionId) }
  /** The uuid of the message `prompt` delivers to `sessionId` under `requestId`, which the backend's `consumed` events name it by. */
  promptedId(sessionId: string, requestId: string): string { return promptedUuid(sessionId, requestId) }
  /** Whether the message `uuid` a `consumed` event of `sessionId` names is one this host sent; false for one a person wrote into the session. */
  sentByHost(sessionId: string, uuid: string): boolean { return this.deliveries.sentByUs(sessionId, uuid) }
  private async reach(id: string, injecting: boolean): Promise<SessionHandle> {
    let handle = this.host.backend.get(id)
    if (handle?.status() === 'closed') handle = undefined
    const known = this.known.get(id)
    // Idle and with nothing running in the background, so the restart loses no work. The main Session's system prompt carries the
    // Policy section, and a process keeps the prompt it started with, so a changed Policy needs a restart as a new revision does.
    const stale = known && (known.revision !== this.host.prompts.current().revision
      || known.role === 'orchestrator' && known.policy !== policyVersion(this.host.store.settings()))
    if (handle && stale && !injecting && handle.status() === 'idle' && handle.runningTasks().length === 0) {
      await handle.close({ graceMs: RESTART_GRACE_MS })
      handle = undefined
    }
    if (handle) return handle
    if (!known) throw new Error(`Session ${id} is not open`)
    return this.ensure(id, known.cwd, known.title, known.role)
  }
  /** Enqueues a steering relay to the main session; relays are durable and retried by `Effects` until delivered, at most once per `requestId`. */
  relay(requestId: string, text: string): void { this.host.effects.enqueue('relay', requestId, { text }) }
  /** Enqueues a durable background notice for injection into the main session; a new notice with the same `name` replaces a still-waiting notice of that `name`. */
  notify(name: string, value: Record<string, unknown>, summary: string): void { this.host.effects.enqueue('notice', name, { value, summary }) }
  /** Waits for currently runnable `notice` effects to settle and returns `'injected'` if notice `name` has reached the main session or `'pending'` if it is still queued. */
  async delivery(name: string): Promise<'injected' | 'pending'> {
    await this.host.effects.idle('notice')
    return this.host.effects.pending('notice', name) ? 'pending' : 'injected'
  }
  /** Injects a notice into the main session without waking it; no-op if the main session is not running. */
  private async inject(name: string, value: Record<string, unknown>, summary: string): Promise<void> {
    const master = this.host.backend.get(this.host.masterId)
    if (!master) return
    // Deduplicate by notice name and payload hash so retries are idempotent while updated payloads still deliver.
    const text = JSON.stringify(value)
    await this.deliveries.send({ key: this.host.masterId, open: async () => master }, `notice:${name}:${key(text)}`, text, { inject: summary }, this.host.lifetime)
  }
  /** Returns the current prompt revision, the active prompt revision of each running session, and whether the main session still has a pending `'prompts'` notice. */
  status() {
    const { store, prompts, effects, backend } = this.host
    const sessions = store.keys(KV.sessions.prompts).flatMap(name => {
      const sessionId = name.slice(KV.sessions.prompts.prefix.length), revision = store.get(name)?.at(-1)
      return backend.get(sessionId) && revision !== undefined ? [{ sessionId, revision }] : []
    })
    return { revision: prompts.current().revision, sessions, notificationPending: effects.pending('notice', 'prompts') }
  }
  /** Returns the prompt version a session runs under (the one it last started with, or the current version). */
  promptVersion(sessionId: string): PromptVersion {
    const revision = this.host.store.get(KV.sessions.prompts(sessionId))?.at(-1)
    return revision === undefined ? this.host.prompts.current() : this.host.prompts.version(revision)
  }
  /** Whether a session is authorized to read `revision` (its active revision or any revision it previously ran under). */
  mayRead(sessionId: string, revision: number): boolean {
    return revision === this.promptVersion(sessionId).revision || (this.host.store.get(KV.sessions.prompts(sessionId)) ?? []).includes(revision)
  }
  /** Returns `sessionId`'s active model API retry state (`{ model_retry }`) for status listings, or `{}` when not waiting on one. */
  modelRetry(sessionId: string | undefined) {
    const retry = sessionId ? this.retryHealth.get(sessionId) : undefined
    return retry ? { model_retry: retry } : {}
  }
  private updateModelHealth(): void {
    const held = this.hold.endsAt()
    if (held) {
      this.host.health.set({ state: 'error', detail: `The subscription usage limit was reached: launches, Input deliveries and relays wait until it resets at ${held}`,
        at: new Date().toISOString() })
      return
    }
    const retries = this.retryHealth.list()
    this.host.health.set(retries.length
      ? { state: 'error', detail: retries.slice(0, 5).map(item => `${item.sessionId}: the model API is failing (${item.reason}); retried ${item.attempts} times, waiting since ${item.since}; the model and retry policy are unchanged`).join('; ') + (retries.length > 5 ? `; ${retries.length - 5} more sessions` : ''), at: retries.at(-1)!.lastAt }
      : { state: 'ready', detail: 'No managed session is waiting on a model API retry' })
  }
  private ticketOf(id: string): Ticket | undefined {
    const ticketId = ticketOfSession(id)
    return ticketId === undefined ? undefined : this.host.store.tickets.get(ticketId)
  }
  /** The tool as the backend exposes it; a worker's tools stop working once its ticket ended, so a person's continuation in its session cannot act for it. */
  private hostTool(tool: HostTool, ticketId?: string): HostTool {
    const { store } = this.host
    return { ...tool, execute: async (args, signal, caller) => {
      const current = ticketId === undefined ? undefined : store.tickets.get(ticketId)
      if (ticketId !== undefined && (!current || !liveTicket(current))) throw new Error('Ticket ended; new work needs a new authorized ticket')
      return tool.execute(args, signal, caller)
    } }
  }
  /** The system prompt of `version` for `role`: a revision marker, the composed role prompt (whose shared part says how host tools are named) and the ticket's mandate. */
  private systemPrompt(version: PromptVersion, role: 'orchestrator' | 'worker', ticket?: Ticket): string {
    const composed = this.host.prompts.compose(version.config, role, ticket ? this.host.environment(ticket) : undefined)
    return `[claude-superagent prompt revision ${version.revision}]\n${composed}\n${ticket ? mandateInstructions(ticket.mandate) : ''}`
  }
  /** Records that session `id` starts under `revision`, after the revisions it started under before. */
  private bind(id: string, revision: number): void {
    const { store } = this.host
    const revisions = store.get(KV.sessions.prompts(id)) ?? []
    if (revisions.at(-1) !== revision) store.set(KV.sessions.prompts(id), [...revisions.filter(item => item !== revision), revision])
  }
  /** Writes the skills of `version` to `<stateDir>/skills/r<revision>/.claude/skills/<name>/SKILL.md` and returns the directory to add. */
  private writeSkills(version: PromptVersion): string {
    const root = join(this.host.stateDir, 'skills', `r${version.revision}`)
    for (const [name, content] of this.host.prompts.skills(version.config)) {
      const bundled = name === 'feishu' || name === 'github' ? bundledSkills[name] : undefined
      const body = version.config.skills[name] ?? ''
      const description = bundled?.description ?? (body.replace(/\s+/g, ' ').slice(0, 120) || 'Custom claude-superagent operational skill.')
      const file = join(root, '.claude', 'skills', `${SKILL_PREFIX}${name}`, 'SKILL.md')
      const text = `---\nname: ${SKILL_PREFIX}${name}\ndescription: ${JSON.stringify(description)}\n---\n\n${content}\n`
      let current: string | undefined
      try { current = readFileSync(file, 'utf8') } catch { /* not written yet */ }
      if (current === text) continue
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
      writeFileSync(file, text, { mode: 0o600 })
    }
    return root
  }
  /** Stops listening to the backend. Sessions are closed by the backend's own `dispose`. */
  dispose(): void {
    this.unsubscribe?.()
    this.unsubscribe = undefined
    this.unhold?.()
    this.unhold = undefined
    this.hold.dispose()
    this.deliveries.dispose()
  }
}
