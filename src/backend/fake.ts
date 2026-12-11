/** A scripted, deterministic `ClaudeBackend` for tests: no process, no network, no timers. */
import { sessionUuid } from './ids.ts'
import { toBackendError } from './errors.ts'
import type { BackendError, BackendEvent, ClaudeBackend, HostTool, OutboundMessage, SessionHandle, SessionKey, SessionSpec, TaskInfo,
  TranscriptEntry, TurnResult } from './types.ts'

/** A task the scripted turn starts. */
export interface TaskScript {
  id: string
  kind?: string
  description?: string
  /** The task outlives the turn until `FakeBackend.finishTask` ends it. */
  afterTurn?: boolean
  /** How a task that ends with the turn ends; default `completed`. */
  end?: 'completed' | 'failed'
}
/** What the fake does for one turn, in this order: events up to the gate, then the rest. */
export interface TurnScript {
  /** Held until it resolves (or the turn is interrupted or the session closed); steers sent meanwhile join this turn. */
  gate?: Promise<unknown>
  retries?: { error: string; status?: number | null; delayMs?: number }[]
  tasks?: TaskScript[]
  text?: string
  /** Overrides of the default successful result. */
  result?: Partial<TurnResult>
  /** The process dies instead of producing a result. */
  exit?: { code: number | null; signal?: string | null; spawnError?: string; error?: BackendError }
}
/** Injectable sources of time, so replays are byte-identical. */
export interface FakeOptions {
  now?: () => Date
  models?: { id: string; label: string }[]
}
const microtask = (): Promise<void> => Promise.resolve()

/** One fake session: runs scripted turns, consuming messages the way the real backends report it. */
class FakeSession implements SessionHandle {
  readonly sessionId: string
  private state: 'starting' | 'running' | 'idle' | 'closed' = 'starting'
  private readonly tasks = new Map<string, TaskInfo>()
  private inbox: OutboundMessage[] = []
  private later: OutboundMessage[] = []
  private waiters: { resolve: () => void; reject: (error: unknown) => void }[] = []
  private lastText = ''
  private abort = new AbortController()
  constructor(readonly key: SessionKey, private readonly owner: FakeBackend, private readonly spec: SessionSpec) {
    this.sessionId = sessionUuid(key)
  }
  /** Marks the session started and announces it. */
  start(): void {
    this.state = 'idle'
    this.owner.emit({ type: 'started', key: this.key, sessionId: this.sessionId, init: { model: this.spec.model,
      tools: this.spec.profile.builtinTools, mcpServers: [{ name: 'sa', status: 'connected' }], apiKeySource: 'none', version: 'fake' } })
  }
  status() { return this.state }
  runningTasks(): readonly TaskInfo[] { return [...this.tasks.values()] }
  lastAssistantText(): string { return this.lastText }
  async send(message: OutboundMessage): Promise<void> {
    if (this.state === 'closed' || this.state === 'starting') throw new Error(`session ${this.key} is ${this.state}`)
    this.owner.record(this.sessionId, { uuid: message.uuid, role: 'user', text: message.text })
    if (typeof message.delivery === 'object') {
      // inject enters the history without waking the model
      this.owner.emit({ type: 'consumed', key: this.key, uuids: [message.uuid] })
      return
    }
    if (this.state === 'idle') {
      this.inbox.push(message)
      this.state = 'running'
      void this.drive()
    } else if (message.delivery === 'steer') this.inbox.push(message)
    else this.later.push(message)
  }
  async interrupt(): Promise<void> {
    if (this.state === 'running') this.abort.abort()
  }
  async stopTask(taskId: string): Promise<boolean> {
    const info = this.tasks.get(taskId)
    if (!info) return false
    this.endTask(taskId, 'stopped')
    return true
  }
  /** Ends a task started by `afterTurn`, or a running one, with `status`. */
  endTask(taskId: string, status: 'completed' | 'failed' | 'stopped'): void {
    const info = this.tasks.get(taskId)
    if (!info) return
    this.tasks.delete(taskId)
    this.owner.emit({ type: 'task', key: this.key, taskId, status, info })
  }
  async close(): Promise<void> {
    if (this.state === 'closed') return
    this.abort.abort()
    for (const id of [...this.tasks.keys()]) this.endTask(id, 'stopped')
    this.finish({ code: 0, signal: null })
  }
  whenIdle(signal?: AbortSignal): Promise<void> {
    if (this.state === 'idle') return Promise.resolve()
    if (this.state === 'closed') return Promise.reject(new Error(`session ${this.key} is closed`))
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject }
      this.waiters.push(waiter)
      signal?.addEventListener('abort', () => {
        this.waiters = this.waiters.filter(item => item !== waiter)
        reject(signal.reason)
      }, { once: true })
    })
  }
  private finish(exit: { code: number | null; signal: string | null; error?: BackendError }): void {
    if (this.state === 'closed') return
    this.state = 'closed'
    this.owner.emit({ type: 'exited', key: this.key, ...exit })
    for (const waiter of this.waiters.splice(0)) waiter.reject(new Error(`session ${this.key} closed`))
  }
  private consume(consumed: string[]): void {
    const messages = this.inbox.splice(0)
    if (!messages.length) return
    const uuids = messages.map(message => message.uuid)
    consumed.push(...uuids)
    this.owner.emit({ type: 'consumed', key: this.key, uuids })
  }
  private async drive(): Promise<void> {
    while (this.state === 'running') {
      await this.turn(this.owner.nextScript(this.key))
      if (this.state !== 'running') return
      if (!this.later.length) break
      this.inbox = this.later
      this.later = []
    }
    if (this.state !== 'running') return
    this.state = 'idle'
    for (const waiter of this.waiters.splice(0)) waiter.resolve()
  }
  private async turn(script: TurnScript): Promise<void> {
    const key = this.key
    const consumed: string[] = []
    this.abort = new AbortController()
    const aborted = new Promise<void>(resolve => { this.abort.signal.addEventListener('abort', () => { resolve() }, { once: true }) })
    this.owner.emit({ type: 'turn-started', key })
    this.consume(consumed)
    script.retries?.forEach((retry, index) => this.owner.emit({ type: 'api-retry', key, attempt: index + 1, maxRetries: script.retries!.length,
      error: retry.error, status: retry.status ?? null, delayMs: retry.delayMs ?? 1000 }))
    for (const task of script.tasks ?? []) {
      const info: TaskInfo = { id: task.id, startedAt: this.owner.now().toISOString(), ...task.kind ? { kind: task.kind } : {},
        ...task.description ? { description: task.description } : {} }
      this.tasks.set(task.id, info)
      this.owner.emit({ type: 'task', key, taskId: task.id, status: 'started', info })
    }
    if (script.gate) await Promise.race([script.gate, aborted])
    else await microtask()
    if (this.state === 'closed') return
    this.consume(consumed)
    if (script.exit) {
      const exit = script.exit
      const error = exit.error ?? toBackendError({ kind: 'exit', code: exit.code, signal: exit.signal ?? null,
        ...exit.spawnError ? { spawnError: exit.spawnError } : {}, gotResult: false }, 'the process ended without a result')
      this.tasks.clear()
      this.finish({ code: exit.code, signal: exit.signal ?? null, ...error ? { error } : {} })
      return
    }
    const interrupted = this.abort.signal.aborted
    if (script.text && !interrupted) {
      this.lastText = script.text
      this.owner.record(this.sessionId, { role: 'assistant', text: script.text })
      this.owner.emit({ type: 'assistant-text', key, text: script.text })
    }
    for (const task of script.tasks ?? []) if (!task.afterTurn) this.endTask(task.id, interrupted ? 'stopped' : task.end ?? 'completed')
    const result: TurnResult = { subtype: interrupted ? 'interrupted' : 'success', isError: false, ...script.text ? { text: script.text } : {}, ...interrupted ? { interrupted } : {},
      costUsd: 0, modelUsage: {}, numTurns: 1, consumed, permissionDenials: 0, ...script.result }
    this.owner.emit({ type: 'turn-ended', key, result })
  }
}
/** In-memory `ClaudeBackend` that replays scripted turns deterministically; events are delivered synchronously, in order. */
export class FakeBackend implements ClaudeBackend {
  readonly kind = 'fake'
  /** Every event emitted so far, for assertions. */
  readonly events: BackendEvent[] = []
  private readonly sessions = new Map<SessionKey, FakeSession>()
  private readonly scripts = new Map<SessionKey, TurnScript[]>()
  private readonly transcripts = new Map<string, TranscriptEntry[]>()
  private readonly listeners = new Set<(event: BackendEvent) => void>()
  private tick = 0
  constructor(private readonly options: FakeOptions = {}) {}
  /** Time source: the injected clock, else one second more per call from a fixed instant. */
  now(): Date { return this.options.now?.() ?? new Date(Date.UTC(2026, 0, 1) + 1000 * this.tick++) }
  /** Queues turn scripts for a session; a turn with no script left succeeds with no text. */
  script(key: SessionKey, turns: TurnScript[]): void { this.scripts.set(key, [...this.scripts.get(key) ?? [], ...turns]) }
  /** @internal */
  nextScript(key: SessionKey): TurnScript { return this.scripts.get(key)?.shift() ?? {} }
  /** Ends a task that outlived its turn. */
  finishTask(key: SessionKey, taskId: string, status: 'completed' | 'failed' | 'stopped' = 'completed'): void { this.sessions.get(key)?.endTask(taskId, status) }
  /** @internal */
  emit(event: BackendEvent): void {
    this.events.push(event)
    if (event.type === 'exited') this.sessions.delete(event.key)
    for (const listener of [...this.listeners]) listener(event)
  }
  /** @internal */
  record(sessionId: string, entry: Omit<TranscriptEntry, 'at'>): void {
    this.transcripts.set(sessionId, [...this.transcripts.get(sessionId) ?? [], { ...entry, at: this.now().toISOString() }])
  }
  async open(spec: SessionSpec, _tools: HostTool[], signal: AbortSignal): Promise<SessionHandle> {
    const existing = this.sessions.get(spec.key)
    if (existing) return existing
    const session = new FakeSession(spec.key, this, spec)
    this.sessions.set(spec.key, session)
    this.transcripts.set(session.sessionId, this.transcripts.get(session.sessionId) ?? [])
    session.start()
    // As in the real backends, the signal bounds the start only: a session already open is its owner's to close.
    if (signal.aborted) void session.close()
    return session
  }
  get(key: SessionKey): SessionHandle | undefined { return this.sessions.get(key) }
  async exists(sessionId: string): Promise<boolean> { return this.transcripts.has(sessionId) }
  async transcript(sessionId: string, offset: number, limit: number): Promise<TranscriptEntry[]> {
    return (this.transcripts.get(sessionId) ?? []).slice(offset, offset + limit)
  }
  async models(): Promise<{ id: string; label: string }[]> {
    return this.options.models ?? [{ id: 'opus', label: 'Opus' }, { id: 'sonnet', label: 'Sonnet' }, { id: 'haiku', label: 'Haiku' }]
  }
  on(listener: (event: BackendEvent) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  /** Keys whose directories `discard` removed, for assertions; the fake has no directories. */
  readonly discarded: SessionKey[] = []
  async discard(key: SessionKey): Promise<void> { if (!this.sessions.has(key)) this.discarded.push(key) }
  async dispose(graceMs: number): Promise<void> {
    for (const session of [...this.sessions.values()]) await session.close()
    void graceMs
  }
}
