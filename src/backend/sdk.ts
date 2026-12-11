/** `ClaudeBackend` on the Claude Agent SDK: one streaming-input `query()` per session, in the host process. */
import { mkdirSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { createSdkMcpServer, getSessionInfo, getSessionMessages, query, tool } from '@anthropic-ai/claude-agent-sdk'
import type { HookCallback, Options, SDKMessage, SDKUserMessage, SettingSource, Settings } from '@anthropic-ai/claude-agent-sdk'
import { toBackendError } from './errors.ts'
import { noWaitRefusal } from './bash-guard.ts'
import { MCP_SERVER, toRawShape, toolContent } from './host-tools.ts'
import { sessionUuid } from './ids.ts'
import { cacheEnv, isolationSettings, preparePrivateDir, profileEnv, roleOptions, sessionCacheDir, sessionTmpDir, type IsolationOptions } from './profiles.ts'
import type { BackendError, BackendEvent, ClaudeBackend, HostTool, OutboundMessage, SessionHandle, SessionKey, SessionSpec, TaskInfo, ToolProfile,
  TranscriptEntry, TurnResult } from './types.ts'

/** The part of the SDK's `Query` this backend uses; the real object satisfies it, a test double can stand in. */
export interface SdkQuery extends AsyncIterable<SDKMessage> {
  interrupt(): Promise<unknown>
  stopTask(taskId: string): Promise<void>
  close(): void
}
/** Signature of the SDK's `query`, narrowed to the streaming-input form used here. */
export type QueryFn = (params: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => SdkQuery
/** Injectable collaborators; each defaults to the SDK's own function. */
export interface SdkBackendOptions {
  query?: QueryFn
  /** Resolves to the stored session, or undefined when no transcript exists. */
  sessionInfo?: (sessionId: string, options: { dir?: string }) => Promise<unknown>
  sessionMessages?: (sessionId: string, options: { dir?: string }) => Promise<{ type: string; uuid: string; message: unknown }[]>
  models?: { id: string; label: string }[]
  now?: () => Date
  /**
   * The sandbox, write block and deny rules the CLI backend writes to `--settings`, passed as the `settings` option (the SDK's
   * equivalent of that flag); each session adds its own `cwd`. Without it a session runs unisolated, so the process entry always sets it.
   */
  isolation?: Omit<IsolationOptions, 'hookCommand' | 'cwd'>
}
const DEFAULT_MODELS = [{ id: 'opus', label: 'Opus' }, { id: 'sonnet', label: 'Sonnet' }, { id: 'haiku', label: 'Haiku' }]
/** Longest foreground command a router session may ask for before the guard refuses it. */
const NO_WAIT_TIMEOUT_MS = 30_000
const SPAWN_CODE = /\b(ENOENT|EACCES|ENOEXEC|EPERM)\b/
const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Whether the command runs a command that a `Bash(<name>)` or `Bash(<name> *)` deny rule names, at a command position. */
function runsBlocked(command: string, rules: readonly string[]): boolean {
  return rules.some(rule => {
    const name = /^Bash\((.+?)(?: \*)?\)$/.exec(rule)?.[1]
    return name !== undefined && new RegExp(`(?:^|[;&|({!\`\\n])\\s*(?:\\S*/)?${escapeRegExp(name)}(?:\\s|$)`).test(command)
  })
}
/**
 * PreToolUse hook for Bash: the only enforcement of the foreground cap (the env cap cannot go below ten minutes), the router's
 * no-wait guard, and a repeat of the deny rules because an `allow` answer from a hook may skip them (unverified).
 */
export function bashHook(profile: ToolProfile): HookCallback {
  return async input => {
    if (input.hook_event_name !== 'PreToolUse' || input.tool_name !== 'Bash') return {}
    const args = (input.tool_input ?? {}) as { command?: unknown; timeout?: unknown; run_in_background?: unknown }
    const command = typeof args.command === 'string' ? args.command : ''
    const deny = (reason: string) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse' as const, permissionDecision: 'deny' as const, permissionDecisionReason: reason } })
    if (runsBlocked(command, profile.disallowedTools)) return deny('This command is blocked in this installation.')
    const background = args.run_in_background === true
    const refusal = profile.noWaitGuard ? noWaitRefusal(args, NO_WAIT_TIMEOUT_MS) : undefined
    if (refusal) return deny(refusal)
    if (background || typeof args.timeout === 'number' && args.timeout <= profile.bashForegroundCapMs) return {}
    return { hookSpecificOutput: { hookEventName: 'PreToolUse' as const, permissionDecision: 'allow' as const,
      updatedInput: { ...args, timeout: profile.bashForegroundCapMs } } }
  }
}

/** Async queue the SDK pulls user messages from; `pulled` runs when the SDK takes a message. */
class InputQueue implements AsyncIterable<SDKUserMessage> {
  private items: { message: SDKUserMessage; pulled?: () => void }[] = []
  private waiting: ((result: IteratorResult<SDKUserMessage>) => void) | undefined
  private ended = false
  push(message: SDKUserMessage, pulled?: () => void): void {
    if (this.ended) return
    if (this.waiting) {
      const resolve = this.waiting
      this.waiting = undefined
      resolve({ done: false, value: message })
      pulled?.()
    } else this.items.push({ message, ...pulled ? { pulled } : {} })
  }
  end(): void {
    this.ended = true
    this.items = []
    this.waiting?.({ done: true, value: undefined })
    this.waiting = undefined
  }
  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    return {
      next: () => {
        const item = this.items.shift()
        if (item) {
          item.pulled?.()
          return Promise.resolve({ done: false, value: item.message })
        }
        if (this.ended) return Promise.resolve({ done: true, value: undefined })
        return new Promise(resolve => { this.waiting = resolve })
      },
      return: () => {
        this.end()
        return Promise.resolve({ done: true, value: undefined })
      },
    }
  }
}

const textOf = (content: unknown): string => {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.flatMap(block => block && typeof block === 'object' && (block as { type?: unknown }).type === 'text' && typeof (block as { text?: unknown }).text === 'string'
    ? [(block as { text: string }).text] : []).join('\n')
}
/** Exit code, signal and spawn failure the SDK's thrown error carries in its message or `code`. */
function exitOf(error: unknown): { code: number | null; signal: string | null; spawnError?: string; message: string } {
  const message = error instanceof Error ? error.message : String(error)
  const named = (error as { code?: unknown } | null)?.code
  const spawn = typeof named === 'string' && SPAWN_CODE.test(named) ? named : SPAWN_CODE.exec(message)?.[1]
  const code = /exited with code (\d+)/i.exec(message)?.[1]
  return { code: code === undefined ? null : Number(code), signal: /terminated by signal (\w+)/i.exec(message)?.[1] ?? null, ...spawn ? { spawnError: spawn } : {}, message }
}

/** One session: a `query()` fed by an input queue, whose messages are mapped to `BackendEvent`s. */
class SdkSession implements SessionHandle {
  readonly sessionId: string
  private state: 'running' | 'idle' | 'closed' = 'idle'
  private readonly tasks = new Map<string, TaskInfo>()
  private readonly input = new InputQueue()
  private readonly abort = new AbortController()
  /** Uuids sent as turn-triggering messages that no frame has reported as consumed yet. */
  private readonly awaiting = new Set<string>()
  /** Of `awaiting`, those sent with `priority: later` while a turn ran: the turn after it takes them. */
  private readonly deferred = new Set<string>()
  private turnConsumed: string[] = []
  private inTurn = false
  private assistantError: string | undefined
  /** The host asked the running turn to end; the next result carries it (`TurnResult.interrupted`). */
  private interruptRequested = false
  private lastText = ''
  private closing = false
  private waiters: { resolve: () => void; reject: (error: unknown) => void }[] = []
  private query!: SdkQuery
  private pumped: Promise<void> = Promise.resolve()
  constructor(readonly key: SessionKey, private readonly owner: SdkBackend, private readonly spec: SessionSpec) {
    this.sessionId = sessionUuid(key)
  }
  /** Starts the query and the loop that reads it. */
  start(tools: HostTool[], resume: boolean): void {
    this.query = this.owner.queryFn({ prompt: this.input, options: this.options(tools, resume) })
    this.pumped = this.pump()
  }
  status() { return this.state }
  runningTasks(): readonly TaskInfo[] { return [...this.tasks.values()] }
  lastAssistantText(): string { return this.lastText }
  /** Builds the SDK options; nothing is inherited from the host process. */
  private options(tools: HostTool[], resume: boolean): Options {
    const { spec } = this
    const { profile } = spec
    const cacheDir = sessionCacheDir(spec.key), tmpDir = this.owner.tmpDir(spec.key)
    mkdirSync(cacheDir, { recursive: true, mode: 0o700 })
    preparePrivateDir(tmpDir)
    const server = tools.length ? { alwaysLoad: true, ...createSdkMcpServer({ name: MCP_SERVER, alwaysLoad: true, tools: tools.map(hostTool => tool(hostTool.name, hostTool.description,
      toRawShape(hostTool), async args => {
        try {
          return { content: toolContent(await hostTool.execute(args, this.abort.signal, this.key)) }
        } catch (error) {
          return { content: [{ type: 'text' as const, text: error instanceof Error ? error.message : String(error) }], isError: true }
        }
      }, { alwaysLoad: true })) }) } : undefined
    return {
      cwd: spec.cwd,
      model: spec.model,
      ...spec.effort ? { effort: spec.effort } : {},
      title: spec.title,
      ...resume ? { resume: this.sessionId } : { sessionId: this.sessionId },
      systemPrompt: spec.systemPrompt.mode === 'replace'
        ? { type: 'custom', prompt: spec.systemPrompt.text, snapshot: false }
        : { type: 'preset', preset: 'claude_code', append: spec.systemPrompt.text, snapshot: false },
      tools: profile.builtinTools,
      allowedTools: profile.allowedTools,
      disallowedTools: profile.disallowedTools,
      permissionMode: profile.permissionMode,
      permissionPrompts: 'none',
      settingSources: roleOptions(spec.role).settingSources as SettingSource[],
      ...this.owner.isolation ? { settings: isolationSettings({ ...this.owner.isolation, cwd: spec.cwd, role: spec.role, cacheDir }) as Settings } : {},
      additionalDirectories: [spec.skillsDir],
      ...server ? { mcpServers: { [MCP_SERVER]: server }, strictMcpConfig: true } : {},
      hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [bashHook(profile)] }] },
      // Replaces the child environment: only what the host allowlisted plus the profile's own variables.
      env: { ...spec.env, ...profileEnv(profile), ...cacheEnv(cacheDir), CLAUDE_CODE_TMPDIR: tmpDir },
      abortController: this.abort,
    }
  }
  async send(message: OutboundMessage): Promise<void> {
    if (this.state === 'closed') throw new Error(`session ${this.key} is closed`)
    const inject = typeof message.delivery === 'object'
    const text = { type: 'text' as const, text: message.text }
    const content = message.images?.length
      ? [...message.images.map(image => ({ type: 'image' as const, source: { type: 'base64' as const, media_type: image.mediaType as 'image/png', data: image.data } })), text]
      : message.text
    const frame: SDKUserMessage = { type: 'user', message: { role: 'user', content }, parent_tool_use_id: null, uuid: message.uuid as SDKUserMessage['uuid'],
      ...inject ? { shouldQuery: false } : message.delivery === 'queue' && this.state === 'running' ? { priority: 'later' as const } : {} }
    this.owner.markUsed(this.sessionId)
    if (inject) {
      this.input.push(frame, () => { this.owner.emit({ type: 'consumed', key: this.key, uuids: [message.uuid] }) })
      return
    }
    this.awaiting.add(message.uuid)
    if (message.delivery === 'queue' && this.state === 'running') this.deferred.add(message.uuid)
    if (this.state === 'idle') this.beginTurn()
    this.input.push(frame)
  }
  async interrupt(): Promise<void> {
    if (this.state !== 'running') return
    this.interruptRequested = true
    await this.query.interrupt()
  }
  async stopTask(taskId: string): Promise<boolean> {
    const info = this.tasks.get(taskId)
    if (!info) return false
    this.tasks.delete(taskId)
    this.owner.emit({ type: 'task', key: this.key, taskId, status: 'stopped', info })
    await this.query.stopTask(taskId)
    return true
  }
  async close(options: { graceMs: number }): Promise<void> {
    if (this.state === 'closed' || this.closing) return
    this.closing = true
    if (this.state === 'running') this.interruptRequested = true
    for (const [taskId, info] of [...this.tasks]) {
      this.tasks.delete(taskId)
      this.owner.emit({ type: 'task', key: this.key, taskId, status: 'stopped', info })
      this.query.stopTask(taskId).catch(() => undefined)
    }
    this.input.end()
    if (options.graceMs > 0) await Promise.race([this.pumped, new Promise(resolve => setTimeout(resolve, options.graceMs))])
    this.query.close()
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
  /** Applies one SDK message; `SdkBackend.feed` reaches it for tests that must act synchronously. */
  handle(message: SDKMessage): void {
    if (this.state === 'closed') return
    const { key } = this
    switch (message.type) {
      case 'assistant': {
        if (message.parent_tool_use_id) return
        this.beginTurn()
        this.consume(message.user_message_uuids)
        if (message.error) this.assistantError = message.error
        const text = textOf(message.message.content)
        if (text) {
          this.lastText = text
          this.owner.emit({ type: 'assistant-text', key, text })
        }
        return
      }
      case 'system':
        if (message.subtype === 'api_retry') {
          this.beginTurn()
          this.owner.emit({ type: 'api-retry', key, attempt: message.attempt, maxRetries: message.max_retries, error: message.error,
            status: message.error_status, delayMs: message.retry_delay_ms })
        } else if (message.subtype === 'task_started') {
          if (message.ambient || message.skip_transcript) return
          const info: TaskInfo = { id: message.task_id, startedAt: this.owner.now().toISOString(), ...message.task_type ? { kind: message.task_type } : {},
            ...message.description ? { description: message.description } : {} }
          this.tasks.set(message.task_id, info)
          this.owner.emit({ type: 'task', key, taskId: message.task_id, status: 'started', info })
        } else if (message.subtype === 'task_notification') {
          const info = this.tasks.get(message.task_id)
          if (!info) return
          this.tasks.delete(message.task_id)
          this.owner.emit({ type: 'task', key, taskId: message.task_id, status: message.status, info })
        }
        return
      case 'result': {
        // A result that names no messages took those of its turn, like the CLI's settle: all but the ones held for the next turn.
        this.consume(message.user_message_uuids ?? [...this.awaiting].filter(uuid => !this.deferred.has(uuid)))
        this.deferred.clear()
        const failed = message.subtype !== 'success'
        const errors = [...failed ? message.errors : [], ...this.assistantError ? [this.assistantError] : []]
        const status = (message as { api_error_status?: unknown }).api_error_status
        const known = typeof status === 'number' ? { status } : {}
        const interrupted = this.interruptRequested
        this.interruptRequested = false
        const error = failed || message.is_error ? toBackendError({ kind: 'result', subtype: message.subtype, isError: message.is_error, hostInterrupted: interrupted,
          message: errors.join('\n'), ...this.assistantError ? { assistantError: this.assistantError } : {}, ...known }, errors.join('\n') || message.subtype) : undefined
        const result: TurnResult = { subtype: message.subtype, isError: message.is_error, ...!failed && message.result ? { text: message.result } : {},
          ...errors.length ? { errors } : {}, ...error ? { error } : {}, ...interrupted ? { interrupted } : {}, ...this.assistantError ? { assistantError: this.assistantError } : {}, ...known, costUsd: message.total_cost_usd, modelUsage: message.modelUsage, numTurns: message.num_turns,
          consumed: this.turnConsumed, permissionDenials: message.permission_denials.length }
        this.turnConsumed = []
        this.inTurn = false
        this.assistantError = undefined
        this.owner.emit({ type: 'turn-ended', key, result })
        if (!this.awaiting.size) {
          this.state = 'idle'
          for (const waiter of this.waiters.splice(0)) waiter.resolve()
        }
        return
      }
      case 'rate_limit_event': {
        // The subscription's usage limit refused the request, as the CLI backend reads the same event: the session ends as a budget hold.
        const info = message.rate_limit_info
        if (info.status !== 'rejected') return
        const resetsAt = typeof info.resetsAt === 'number' ? new Date(info.resetsAt * 1000).toISOString() : undefined
        this.closing = true
        this.query.close()
        this.finish({ code: null, signal: null }, undefined, undefined, { class: 'budget-hold', code: 'usage_limit',
          message: resetsAt ? `usage limit reached until ${resetsAt}` : 'usage limit reached', ...resetsAt ? { resetsAt } : {} })
        return
      }
      default:
    }
  }
  /** Marks the session running and announces the turn, unless one is already in progress. */
  private beginTurn(): void {
    if (this.inTurn || this.state === 'closed') return
    this.inTurn = true
    this.state = 'running'
    this.owner.emit({ type: 'turn-started', key: this.key })
  }
  private consume(uuids: readonly string[] | undefined): void {
    const fresh = (uuids ?? []).filter(uuid => this.awaiting.delete(uuid))
    if (!fresh.length) return
    this.turnConsumed.push(...fresh)
    this.owner.emit({ type: 'consumed', key: this.key, uuids: fresh })
  }
  private async pump(): Promise<void> {
    try {
      for await (const message of this.query) this.handle(message)
      if (!this.closing) this.finish({ code: 0, signal: null }, this.state === 'running' ? 'the stream ended without a result' : undefined)
    } catch (error) {
      if (this.closing || this.state === 'closed') return
      const exit = exitOf(error)
      this.finish({ code: exit.code, signal: exit.signal }, exit.message, exit.spawnError)
    }
  }
  /** Ends the session: `message` is set when the end was not requested, and then classified. */
  private finish(exit: { code: number | null; signal: string | null }, message?: string, spawnError?: string, fatal?: BackendError): void {
    if (this.state === 'closed') return
    const error: BackendError | undefined = fatal ?? (message === undefined ? undefined
      : toBackendError({ kind: 'exit', ...exit, ...spawnError ? { spawnError } : {}, gotResult: false }, message))
    this.state = 'closed'
    this.input.end()
    this.abort.abort()
    this.tasks.clear()
    this.owner.emit({ type: 'exited', key: this.key, ...exit, ...error ? { error } : {} })
    for (const waiter of this.waiters.splice(0)) waiter.reject(new Error(`session ${this.key} closed`))
  }
}

/** `ClaudeBackend` that runs sessions in-process on the Agent SDK; it never reads credentials itself (the session's `env` carries them). */
export class SdkBackend implements ClaudeBackend {
  readonly kind = 'sdk'
  /** @internal */
  readonly queryFn: QueryFn
  /** @internal */
  readonly isolation: SdkBackendOptions['isolation']
  private readonly sessions = new Map<SessionKey, SdkSession>()
  /** Sessions this process opened, with whether a message ever reached them (only then does a transcript exist to resume). */
  private readonly known = new Map<string, { cwd: string; used: boolean }>()
  private readonly listeners = new Set<(event: BackendEvent) => void>()
  /** Discards in progress, which an open of the same session waits for so it does not lose the directories it creates. */
  private readonly discarding = new Map<SessionKey, Promise<void>>()
  constructor(private readonly options: SdkBackendOptions = {}) {
    this.queryFn = options.query ?? (params => query(params))
    this.isolation = options.isolation
  }
  /** @internal */
  now(): Date { return this.options.now?.() ?? new Date() }
  /** @internal */
  emit(event: BackendEvent): void {
    if (event.type === 'exited') this.sessions.delete(event.key)
    for (const listener of [...this.listeners]) listener(event)
  }
  /** @internal */
  markUsed(sessionId: string): void {
    const entry = this.known.get(sessionId)
    if (entry) entry.used = true
  }
  /** @internal Applies an SDK message to a session synchronously, as if the stream had delivered it. */
  feed(key: SessionKey, message: SDKMessage): void { this.sessions.get(key)?.handle(message) }
  /** @internal The session's `CLAUDE_CODE_TMPDIR` (`sessionTmpDir`). */
  tmpDir(key: SessionKey): string { return sessionTmpDir(key, this.isolation?.stateDir ?? '') }
  private stored(sessionId: string, dir: string | undefined): Promise<boolean> {
    const info = this.options.sessionInfo ?? ((id: string, options: { dir?: string }) => getSessionInfo(id, options))
    return info(sessionId, dir ? { dir } : {}).then(found => found !== undefined, () => false)
  }
  async open(spec: SessionSpec, tools: HostTool[], signal: AbortSignal): Promise<SessionHandle> {
    await this.discarding.get(spec.key)?.catch(() => undefined)
    const existing = this.sessions.get(spec.key)
    if (existing) return existing
    const sessionId = sessionUuid(spec.key)
    const resume = this.known.get(sessionId)?.used === true || await this.stored(sessionId, spec.cwd)
    const raced = this.sessions.get(spec.key)
    if (raced) return raced
    const session = new SdkSession(spec.key, this, spec)
    this.sessions.set(spec.key, session)
    this.known.set(sessionId, { cwd: spec.cwd, used: resume })
    session.start(tools, resume)
    // The SDK reports `system/init` only with the first message, so `started` is announced here from the spec.
    this.emit({ type: 'started', key: spec.key, sessionId, init: { model: spec.model, tools: spec.profile.builtinTools,
      mcpServers: tools.length ? [{ name: MCP_SERVER, status: 'pending' }] : [], apiKeySource: 'unverified', version: 'sdk' } })
    // The signal bounds the start only, which is over here: a host stop closes a started session itself, with its grace.
    if (signal.aborted) void session.close({ graceMs: 0 })
    return session
  }
  get(key: SessionKey): SessionHandle | undefined { return this.sessions.get(key) }
  async exists(sessionId: string): Promise<boolean> {
    return this.known.has(sessionId) || this.stored(sessionId, undefined)
  }
  async transcript(sessionId: string, offset: number, limit: number): Promise<TranscriptEntry[]> {
    const read = this.options.sessionMessages ?? ((id: string, options: { dir?: string }) => getSessionMessages(id, options))
    const dir = this.known.get(sessionId)?.cwd
    const messages = await read(sessionId, dir ? { dir } : {})
    // The SDK keeps no timestamp per message, so `at` is empty rather than invented.
    return messages.flatMap((entry): TranscriptEntry[] => {
      const text = textOf((entry.message as { content?: unknown } | null)?.content)
      return text && (entry.type === 'user' || entry.type === 'assistant' || entry.type === 'system') ? [{ uuid: entry.uuid, role: entry.type, text, at: '' }] : []
    }).slice(offset, offset + limit)
  }
  async models(): Promise<{ id: string; label: string }[]> { return this.options.models ?? DEFAULT_MODELS }
  on(listener: (event: BackendEvent) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  async discard(key: SessionKey): Promise<void> {
    if (this.sessions.has(key)) return
    const run = Promise.all([sessionCacheDir(key), this.tmpDir(key)].map(dir => rm(dir, { recursive: true, force: true }))).then(() => {})
    this.discarding.set(key, run)
    try { await run } finally { if (this.discarding.get(key) === run) this.discarding.delete(key) }
  }
  async dispose(graceMs: number): Promise<void> {
    await Promise.all([...this.sessions.values()].map(session => session.close({ graceMs })))
  }
}
