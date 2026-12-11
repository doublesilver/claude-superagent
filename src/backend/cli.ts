/**
 * `ClaudeBackend` over one `claude -p --input-format stream-json --output-format stream-json --verbose` child process per session
 * (PORT-PLAN 3.3 with the W0 corrections in docs/evidence/w0-claude-flags.md).
 */
import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { toBackendError } from './errors.ts'
import { MCP_SERVER } from './host-tools.ts'
import { McpHttpHost } from './mcp-http.ts'
import { CLI_COMMON_ARGS, CLI_ISOLATION_ARGS, NO_WAIT_MAX_TIMEOUT_MS, cacheEnv, isolationSettings, preparePrivateDir, profileEnv, safeName, sessionCacheDir, sessionTmpDir } from './profiles.ts'
import { parseFrame, StreamTranslator, type Signal } from './stream-json.ts'
import { sessionUuid } from './ids.ts'
import type { BackendError, BackendEvent, ClaudeBackend, HostTool, OutboundMessage, SessionHandle, SessionKey, SessionSpec, TaskInfo,
  TranscriptEntry } from './types.ts'

/** Variables a child must never inherit: with an API key `-p` bills the key instead of the subscription; the tokens would reach worker code. */
export const FORBIDDEN_ENV = ['ANTHROPIC_API_KEY', 'GH_TOKEN', 'GITHUB_TOKEN'] as const
/** Options of `CliBackend`; only `stateDir` is required. */
export interface CliBackendOptions {
  /** Holds `run/`: per-session MCP config, settings and prompt files (mode 0600), which workers must not be able to read. */
  stateDir: string
  /** The executable and its leading arguments; default `['claude']`. */
  command?: readonly string[]
  /** Where Claude Code keeps `projects/<cwd>/<session>.jsonl`; default `$CLAUDE_CONFIG_DIR` or `~/.claude`. */
  claudeConfigDir?: string
  /** Command that runs `hook-bash`; default the built `hook-bash.js` next to this module, run with the current node. */
  hookCommand?: readonly string[]
  /** Secret locations sessions must not read (from config), beside the built-in ones of `isolationSettings`; `<stateDir>/run` is always added. */
  secretPaths?: readonly string[]
  /** Locations sessions must not write (the installation, the configuration file), beside the built-in ones of `isolationSettings`. */
  protectedPaths?: readonly string[]
  /** Hosts sandboxed commands may reach; default `DEFAULT_ALLOWED_DOMAINS`. */
  allowedDomains?: readonly string[]
  /** The agent's CLI credential directories (`isolation.agentSecretPaths`); default the two of docs/006. */
  agentSecretPaths?: readonly string[]
  /** Whether Claude Code adds its commit trailer and pull request attribution; default false. */
  attribution?: boolean
  /** Replaceable `child_process.spawn`, for tests. */
  spawn?: typeof nodeSpawn
  /** How long `open` waits for the CLI to answer its first control request. */
  startTimeoutMs?: number
  now?: () => Date
  /** How long a worker session may sit idle (no turn, no background task) before its process is closed; default 120000, 0 turns it off. The next `open` resumes it. */
  idleTtlMs?: number
  /** Replaceable timer for the idle TTL, for tests: runs `run` after `ms` and returns the function that cancels it; default `setTimeout` (unref'd). */
  schedule?: (run: () => void, ms: number) => () => void
}
/** Default idle TTL of a worker session's process (PORT-PLAN 3.3). */
const DEFAULT_IDLE_TTL_MS = 120_000
/** How long the idle close waits for the process to end on SIGINT before SIGTERM. */
const IDLE_CLOSE_GRACE_MS = 5000
const FALLBACK_MODELS = [{ id: 'opus', label: 'Opus' }, { id: 'sonnet', label: 'Sonnet' }, { id: 'haiku', label: 'Haiku' }]
const quote = (word: string): string => /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`
/** How many transcript entries a session keeps in memory, for the reads made before Claude Code wrote its transcript file. */
export const TRANSCRIPT_MEMORY = 500
const flatText = (content: unknown): string => typeof content === 'string' ? content
  : Array.isArray(content) ? content.map(block => block && typeof block === 'object' && (block as { type?: unknown }).type === 'text' ? String((block as { text?: unknown }).text ?? '') : '').join('') : ''

/** One running `claude` process and the contract-level view of it. */
class CliSession implements SessionHandle {
  readonly sessionId: string
  private state: 'starting' | 'running' | 'idle' | 'closing' | 'closed' = 'starting'
  private child!: ChildProcess
  private readonly translator: StreamTranslator
  private readonly outstanding = new Set<string>()
  private readonly injected = new Set<string>()
  private readonly tasks = new Map<string, TaskInfo>()
  /** Tasks `stopTask` reported stopped whose end the CLI has not announced yet. */
  private readonly stopped = new Set<string>()
  private readonly controls = new Map<string, { resolve: (response: unknown) => void; reject: (error: Error) => void }>()
  /** Cancels the armed idle timer; set while the session is idle with no task. */
  private cancelIdle: (() => void) | undefined
  private waiters: { resolve: () => void; reject: (error: unknown) => void }[] = []
  private lastText = ''
  private requests = 0
  private stderrTail = ''
  /** Set when the host ends the session for a reason the exit code does not show (wrong auth source, usage limit). */
  private fatal: BackendError | undefined
  /** True once `started` was emitted; a session that fails before that never reports `exited`. */
  private announced = false
  /** Resolves once the process is gone and `exited` has been emitted. */
  readonly exited: Promise<void>
  private markExited!: () => void
  constructor(readonly key: SessionKey, private readonly owner: CliBackend, private readonly spec: SessionSpec, resume: boolean) {
    this.sessionId = sessionUuid(key)
    this.translator = new StreamTranslator(key, this.injected, owner.now, owner.costOf(this.sessionId, resume))
    this.exited = new Promise(resolve => { this.markExited = resolve })
  }
  /** True once `close` was called or the process ended. */
  get closing(): boolean { return this.state === 'closing' || this.state === 'closed' }
  status(): 'starting' | 'running' | 'idle' | 'closed' { return this.closing ? 'closed' : this.state as 'starting' | 'running' | 'idle' }
  runningTasks(): readonly TaskInfo[] { return [...this.tasks.values()] }
  lastAssistantText(): string { return this.lastText }
  /** Spawns the process, waits for it to answer `initialize`, and announces `started`. */
  async start(args: string[], env: Record<string, string>, signal: AbortSignal, timeoutMs: number): Promise<void> {
    const child = this.owner.spawn(this.owner.command[0]!, [...this.owner.command.slice(1), ...args], { cwd: this.spec.cwd, env, stdio: ['pipe', 'pipe', 'pipe'] })
    this.child = child
    child.stdin?.on('error', () => {})
    child.stderr?.on('data', (chunk: Buffer) => { this.stderrTail = (this.stderrTail + chunk.toString('utf8')).slice(-300) })
    if (child.stdout) createInterface({ input: child.stdout }).on('line', line => { this.onLine(line) })
    child.once('error', error => { this.onExit(null, null, (error as NodeJS.ErrnoException).code ?? 'EUNKNOWN', error.message) })
    child.once('close', (code, signalName) => { this.onExit(code, signalName) })
    // The signal bounds the start only: a host stop closes a started session itself, with its grace, so a running turn is not cut.
    const aborted = () => { void this.close({ graceMs: 0 }) }
    if (signal.aborted) aborted(); else signal.addEventListener('abort', aborted, { once: true })
    try {
      const response = await this.control({ subtype: 'initialize' }, timeoutMs)
      if (this.closing) throw new Error(`session ${this.key} was closed while starting`)
      this.settle()
      this.rearm()
      this.announced = true
      const info = response as { claude_code_version?: string; models?: unknown } | undefined
      this.owner.setModels(info?.models)
      this.owner.emit({ type: 'started', key: this.key, sessionId: this.sessionId, ...child.pid ? { pid: child.pid } : {},
        init: { model: this.spec.model, tools: this.spec.profile.builtinTools, mcpServers: [{ name: MCP_SERVER, status: 'pending' }],
          // The CLI reports apiKeySource only in the first turn's init frame, which is where the real check runs.
          apiKeySource: 'unverified', version: info?.claude_code_version ?? 'unknown' } })
    } catch (error) {
      child.kill('SIGKILL')
      await this.exited
      throw error
    } finally { signal.removeEventListener('abort', aborted) }
  }
  async send(message: OutboundMessage): Promise<void> {
    if (this.state === 'starting' || this.closing) throw new Error(`session ${this.key} is ${this.status()}`)
    const inject = typeof message.delivery === 'object'
    const content = message.images?.length
      ? [{ type: 'text', text: message.text }, ...message.images.map(image => ({ type: 'image', source: { type: 'base64', media_type: image.mediaType, data: image.data } }))]
      : message.text
    // `priority: later` makes the CLI hold the message for a new turn; without it a message sent mid-turn joins that turn (W0 #1).
    const later = message.delivery === 'queue' && this.state === 'running'
    const frame = { type: 'user', message: { role: 'user', content }, parent_tool_use_id: null, session_id: this.sessionId, uuid: message.uuid,
      ...later ? { priority: 'later' } : {}, ...inject ? { shouldQuery: false } : {} }
    this.owner.record(this.sessionId, { uuid: message.uuid, role: 'user', text: message.text })
    if (inject) this.injected.add(message.uuid)
    else {
      this.outstanding.add(message.uuid)
      if (this.state === 'idle') this.state = 'running'
    }
    this.rearm()
    await this.write(frame)
  }
  async interrupt(): Promise<void> {
    if (this.state !== 'running') return
    this.translator.interruptRequested = true
    await this.control({ subtype: 'interrupt' })
  }
  async stopTask(taskId: string): Promise<boolean> {
    if (!this.tasks.has(taskId) || this.closing) return false
    const ok = await this.control({ subtype: 'stop_task', task_id: taskId }).then(() => true, () => false)
    const info = this.tasks.get(taskId)
    if (ok && info) {
      this.tasks.delete(taskId)
      this.stopped.add(taskId)
      this.owner.emit({ type: 'task', key: this.key, taskId, status: 'stopped', info })
    }
    return ok
  }
  /** SIGINT ends the process cleanly (W0 #6); SIGTERM follows after `graceMs`, SIGKILL if that is ignored too. */
  async close(options: { graceMs: number }): Promise<void> {
    if (this.closing) return this.exited
    this.cancelIdle?.()
    if (this.state === 'running') this.translator.interruptRequested = true
    this.state = 'closing'
    this.child.kill('SIGINT')
    const term = setTimeout(() => { this.child.kill('SIGTERM') }, options.graceMs)
    const kill = setTimeout(() => { this.child.kill('SIGKILL') }, options.graceMs + 5000)
    await this.exited
    clearTimeout(term)
    clearTimeout(kill)
  }
  whenIdle(signal?: AbortSignal): Promise<void> {
    if (this.state === 'idle') return Promise.resolve()
    if (this.closing) return Promise.reject(new Error(`session ${this.key} is closed`))
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject }
      this.waiters.push(waiter)
      signal?.addEventListener('abort', () => {
        this.waiters = this.waiters.filter(item => item !== waiter)
        reject(signal.reason)
      }, { once: true })
    })
  }
  private write(frame: unknown): Promise<void> {
    return new Promise((resolve, reject) => {
      const stdin = this.child.stdin
      if (!stdin?.writable) return reject(new Error(`session ${this.key} cannot be written to`))
      stdin.write(`${JSON.stringify(frame)}\n`, error => { if (error) reject(error); else resolve() })
    })
  }
  /** Sends a control request and resolves with its response payload; rejects on an error response, a closed session or a timeout. */
  private control(request: Record<string, unknown>, timeoutMs = 10_000): Promise<unknown> {
    const requestId = `req-${++this.requests}`
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => { this.controls.delete(requestId); reject(new Error(`control request ${String(request.subtype)} timed out`)) }, timeoutMs)
      this.controls.set(requestId, { resolve: ok => { clearTimeout(timer); resolve(ok) }, reject: error => { clearTimeout(timer); reject(error) } })
      this.write({ type: 'control_request', request_id: requestId, request }).catch((error: unknown) => {
        clearTimeout(timer)
        this.controls.delete(requestId)
        reject(error instanceof Error ? error : new Error(String(error)))
      })
    })
  }
  private onLine(line: string): void {
    // Once the host has decided to end the session, nothing more the process says may reach the caller.
    const frame = this.fatal ? undefined : parseFrame(line)
    if (!frame) return
    for (const signal of this.translator.translate(frame)) this.onSignal(signal)
  }
  /**
   * (Re)starts the idle countdown while nothing runs: no turn, no background task (which includes those a worker handed to a person).
   * Only worker sessions count down; the main Session also takes notices that are dropped while it is not running.
   * Any signal restarts it, and expiry re-checks, so a turn or task that began meanwhile keeps the process.
   */
  private rearm(): void {
    this.cancelIdle?.()
    this.cancelIdle = undefined
    const ttl = this.owner.idleTtlMs
    if (ttl <= 0 || this.spec.role !== 'worker' || this.state !== 'idle' || this.tasks.size) return
    this.cancelIdle = this.owner.schedule(() => {
      this.cancelIdle = undefined
      if (this.state === 'idle' && !this.tasks.size) void this.close({ graceMs: IDLE_CLOSE_GRACE_MS })
    }, ttl)
  }
  private onSignal(signal: Signal): void {
    this.dispatch(signal)
    this.rearm()
  }
  private dispatch(signal: Signal): void {
    switch (signal.type) {
      case 'control-response': {
        const pending = this.controls.get(signal.requestId)
        if (!pending) return
        this.controls.delete(signal.requestId)
        if (!signal.ok) return pending.reject(new Error(signal.error))
        pending.resolve(signal.response)
        return
      }
      case 'init':
        if (signal.apiKeySource !== 'none') this.terminate({ class: 'permanent', code: 'api_key_source',
          message: `the CLI reports apiKeySource "${signal.apiKeySource}", not "none": it would not use the subscription login` })
        return
      case 'usage-rejected':
        this.terminate({ class: 'budget-hold', code: 'usage_limit', message: signal.resetsAt ? `usage limit reached until ${signal.resetsAt}` : 'usage limit reached',
          ...signal.resetsAt ? { resetsAt: signal.resetsAt } : {} })
        return
      case 'settled':
        this.outstanding.delete(signal.uuid)
        this.injected.delete(signal.uuid)
        // The CLI drops a message whose uuid is already in the transcript: it completes without a turn, so no `turn-ended` will follow.
        if (this.state === 'running' && !this.outstanding.size && !this.translator.turnOpen) this.settle()
        return
      case 'turn-started': if (this.state === 'idle') this.state = 'running'; break
      case 'assistant-text':
        this.lastText = signal.text
        this.owner.record(this.sessionId, { role: 'assistant', text: signal.text })
        break
      case 'task':
        if (signal.status === 'started' && signal.info) this.tasks.set(signal.taskId, signal.info)
        else {
          // The end of a task `stopTask` already reported, which the CLI announces too (before or after its answer).
          if (this.stopped.delete(signal.taskId)) return
          this.tasks.delete(signal.taskId)
        }
        break
      case 'turn-ended':
        for (const uuid of signal.result.consumed) this.outstanding.delete(uuid)
        if (this.state === 'running' && !this.outstanding.size) {
          this.owner.emit(signal)
          this.settle()
          return
        }
        break
    }
    this.owner.emit(signal)
  }
  private settle(): void {
    this.state = 'idle'
    for (const waiter of this.waiters.splice(0)) waiter.resolve()
  }
  /** Ends the process for a host-side reason; the `exited` event carries `error` instead of one derived from the exit code. */
  private terminate(error: BackendError): void {
    if (this.fatal || this.closing) return
    this.fatal = error
    this.child.kill('SIGTERM')
  }
  private onExit(code: number | null, signal: string | null, spawnError?: string, detail?: string): void {
    if (this.state === 'closed') return
    this.cancelIdle?.()
    const clean = this.state === 'idle' && code === 0
    const requested = this.state === 'closing'
    this.state = 'closed'
    const tail = this.stderrTail.trim() ? `: ${this.stderrTail.trim().slice(-200)}` : ''
    const message = detail ?? `claude ended (code ${code ?? 'none'}, signal ${signal ?? 'none'})${tail}`
    const error = this.fatal ?? (requested ? undefined : toBackendError({ kind: 'exit', code, signal, ...spawnError ? { spawnError } : {}, gotResult: clean }, message))
    for (const control of this.controls.values()) control.reject(new Error(message))
    this.controls.clear()
    if (this.announced) {
      for (const [taskId, info] of this.tasks) this.owner.emit({ type: 'task', key: this.key, taskId, status: 'stopped', info })
      this.tasks.clear()
      this.owner.emit({ type: 'exited', key: this.key, code, signal, ...error ? { error } : {} })
    }
    this.owner.rememberCost(this.sessionId, this.translator.totalCost)
    this.owner.forget(this.key, this)
    for (const waiter of this.waiters.splice(0)) waiter.reject(new Error(`session ${this.key} closed`))
    this.markExited()
  }
}

/** Runs Claude sessions as `claude -p` child processes, with the host's tools served over loopback HTTP MCP. */
export class CliBackend implements ClaudeBackend {
  readonly kind = 'cli'
  /** @internal */
  readonly command: readonly string[]
  /** @internal */
  readonly spawn: typeof nodeSpawn
  /** @internal */
  readonly now: () => Date
  /** @internal */
  readonly idleTtlMs: number
  /** @internal */
  readonly schedule: (run: () => void, ms: number) => () => void
  private readonly runDir: string
  private readonly configDir: string
  private readonly configEnv: Record<string, string>
  private readonly hookCommand: readonly string[]
  private readonly sessions = new Map<SessionKey, CliSession>()
  private readonly opening = new Map<SessionKey, Promise<CliSession>>()
  /** Discards in progress, which a start of the same session waits for so it does not lose the directories it creates. */
  private readonly discarding = new Map<SessionKey, Promise<void>>()
  private readonly transcripts = new Map<string, TranscriptEntry[]>()
  private readonly listeners = new Set<(event: BackendEvent) => void>()
  private readonly mcp = new McpHttpHost()
  /** `total_cost_usd` is cumulative for the session and carries over `--resume`, so a new process needs the last total to report a turn's own cost. */
  private readonly costs = new Map<string, number>()
  private modelList = FALLBACK_MODELS
  constructor(private readonly options: CliBackendOptions) {
    this.command = options.command ?? ['claude']
    this.spawn = options.spawn ?? nodeSpawn
    this.now = options.now ?? (() => new Date())
    this.idleTtlMs = options.idleTtlMs ?? DEFAULT_IDLE_TTL_MS
    this.schedule = options.schedule ?? ((run, ms) => { const timer = setTimeout(run, ms); timer.unref(); return () => { clearTimeout(timer) } })
    this.runDir = join(options.stateDir, 'run')
    const configured = options.claudeConfigDir ?? process.env.CLAUDE_CONFIG_DIR
    this.configDir = configured ?? join(homedir(), '.claude')
    // A child must keep its login and transcripts in the directory this backend reads them from.
    this.configEnv = configured === undefined ? {} : { CLAUDE_CONFIG_DIR: configured }
    this.hookCommand = options.hookCommand ?? [process.execPath, fileURLToPath(new URL('./hook-bash.js', import.meta.url))]
  }
  async open(spec: SessionSpec, tools: HostTool[], signal: AbortSignal): Promise<SessionHandle> {
    for (;;) {
      const pending = this.opening.get(spec.key)
      if (pending) return pending
      const existing = this.sessions.get(spec.key)
      if (!existing) break
      if (!existing.closing) return existing
      await existing.exited
    }
    const opening = this.start(spec, tools, signal)
    this.opening.set(spec.key, opening)
    try { return await opening } finally { this.opening.delete(spec.key) }
  }
  get(key: SessionKey): SessionHandle | undefined { return this.sessions.get(key) }
  async exists(sessionId: string): Promise<boolean> {
    return this.transcripts.has(sessionId) || await this.findTranscript(sessionId) !== undefined
  }
  async transcript(sessionId: string, offset: number, limit: number): Promise<TranscriptEntry[]> {
    const file = await this.findTranscript(sessionId)
    const entries = file ? await this.readTranscript(file) : this.transcripts.get(sessionId) ?? []
    return entries.slice(offset, offset + limit)
  }
  async models(): Promise<{ id: string; label: string }[]> { return this.modelList }
  on(listener: (event: BackendEvent) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  async discard(key: SessionKey): Promise<void> {
    // A session that is ending is still listed while its `exited` event runs, which is where a discard usually comes from.
    if (this.opening.has(key) || this.sessions.get(key)?.closing === false) return
    const run = Promise.all([sessionCacheDir(key), sessionTmpDir(key, this.options.stateDir)].map(dir => rm(dir, { recursive: true, force: true }))).then(() => {})
    this.discarding.set(key, run)
    try { await run } finally { if (this.discarding.get(key) === run) this.discarding.delete(key) }
  }
  async dispose(graceMs: number): Promise<void> {
    await Promise.allSettled([...this.opening.values()])
    await Promise.all([...this.sessions.values()].map(session => session.close({ graceMs })))
    await this.mcp.close()
  }
  /** @internal */
  emit(event: BackendEvent): void { for (const listener of [...this.listeners]) listener(event) }
  /** @internal */
  record(sessionId: string, entry: Omit<TranscriptEntry, 'at'>): void {
    let entries = this.transcripts.get(sessionId)
    if (!entries) { entries = []; this.transcripts.set(sessionId, entries) }
    entries.push({ ...entry, at: this.now().toISOString() })
    if (entries.length > TRANSCRIPT_MEMORY) entries.splice(0, entries.length - TRANSCRIPT_MEMORY)
  }
  /** @internal */
  setModels(list: unknown): void {
    const models = (Array.isArray(list) ? list : []).flatMap((item: { value?: unknown; displayName?: unknown }) =>
      typeof item?.value === 'string' && item.value !== 'default' ? [{ id: item.value, label: typeof item.displayName === 'string' ? item.displayName : item.value }] : [])
    if (models.length) this.modelList = models
  }
  /** @internal */
  costOf(sessionId: string, resume: boolean): number | null { return resume ? this.costs.get(sessionId) ?? null : 0 }
  /** @internal */
  rememberCost(sessionId: string, total: number | null): void { if (total !== null) this.costs.set(sessionId, total) }
  /** @internal */
  forget(key: SessionKey, session: CliSession): void {
    if (this.sessions.get(key) === session) this.sessions.delete(key)
    this.mcp.unregister(key)
  }
  private async start(spec: SessionSpec, tools: HostTool[], signal: AbortSignal): Promise<CliSession> {
    await this.discarding.get(spec.key)?.catch(() => undefined)
    const cacheDir = sessionCacheDir(spec.key), tmpDir = sessionTmpDir(spec.key, this.options.stateDir)
    const env = { ...spec.env, ...profileEnv(spec.profile), ...cacheEnv(cacheDir), CLAUDE_CODE_TMPDIR: tmpDir, ...this.configEnv }
    const leaked = FORBIDDEN_ENV.filter(name => name in env)
    if (leaked.length) throw new Error(`the child environment must not contain ${leaked.join(', ')}`)
    await this.mcp.start()
    const name = safeName(spec.key)
    const files = { mcp: join(this.runDir, `${name}.mcp.json`), settings: join(this.runDir, `${name}.settings.json`), prompt: join(this.runDir, `${name}.prompt.md`) }
    const pluginDir = join(this.options.stateDir, 'plugins', name)
    await Promise.all([this.runDir, cacheDir].map(dir => mkdir(dir, { recursive: true, mode: 0o700 })))
    preparePrivateDir(tmpDir)
    const registration = this.mcp.register(spec.key, spec.role, tools)
    const resume = await this.hasConversation(sessionUuid(spec.key))
    const session = new CliSession(spec.key, this, spec, resume)
    try {
      await Promise.all([
        writeFile(files.mcp, JSON.stringify({ mcpServers: { [MCP_SERVER]: { type: 'http', url: registration.url, alwaysLoad: true } } }), { mode: 0o600 }),
        writeFile(files.settings, JSON.stringify(isolationSettings({ hookCommand: this.hookCommandLine(spec), cwd: spec.cwd, stateDir: this.options.stateDir,
          claudeConfigDir: this.configDir, denyRead: [...this.options.secretPaths ?? [], this.runDir], denyWrite: this.options.protectedPaths ?? [],
          role: spec.role, cacheDir, ...this.options.attribution ? { attribution: true } : {},
          ...this.options.agentSecretPaths ? { agentSecretPaths: this.options.agentSecretPaths } : {},
          ...this.options.allowedDomains ? { allowedDomains: this.options.allowedDomains } : {} })), { mode: 0o600 }),
        writeFile(files.prompt, spec.systemPrompt.text, { mode: 0o600 }),
        this.writeSkillsPlugin(pluginDir, spec.skillsDir),
      ])
      this.sessions.set(spec.key, session)
      this.transcripts.set(session.sessionId, this.transcripts.get(session.sessionId) ?? [])
      await session.start(this.args(spec, session.sessionId, resume, files, existsSync(join(pluginDir, 'skills')) ? pluginDir : undefined), env, signal, this.options.startTimeoutMs ?? 30_000)
      return session
    } catch (error) {
      this.forget(spec.key, session)
      throw error
    }
  }
  /**
   * Makes the skills of `skillsDir` (`<skillsDir>/.claude/skills/<name>/SKILL.md`) loadable under `--setting-sources ""`: `--add-dir` skills only
   * load when the `project` source is on, which would also pull in the worker folder's own hooks and CLAUDE.md (W0 #7). A plugin directory
   * whose `skills` links to them loads with isolation intact; the `Skill` tool still takes the bare skill name.
   */
  private async writeSkillsPlugin(pluginDir: string, skillsDir: string): Promise<void> {
    const skills = join(skillsDir, '.claude', 'skills')
    await rm(join(pluginDir, 'skills'), { force: true })
    if (!existsSync(skills)) return
    await mkdir(join(pluginDir, '.claude-plugin'), { recursive: true, mode: 0o700 })
    await writeFile(join(pluginDir, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: MCP_SERVER, version: '1.0.0', description: 'claude-superagent operational skills' }))
    await symlink(skills, join(pluginDir, 'skills'))
  }
  private hookCommandLine(spec: SessionSpec): string {
    return [...this.hookCommand.map(quote), '--cap-ms', String(spec.profile.bashForegroundCapMs), ...spec.profile.noWaitGuard ? ['--no-wait', '--no-wait-max-ms', String(NO_WAIT_MAX_TIMEOUT_MS)] : []].join(' ')
  }
  private args(spec: SessionSpec, sessionId: string, resume: boolean, files: { mcp: string; settings: string; prompt: string }, pluginDir?: string): string[] {
    const { profile } = spec
    return [...CLI_COMMON_ARGS, '--model', spec.model, ...spec.effort ? ['--effort', spec.effort] : [],
      resume ? '--resume' : '--session-id', sessionId, '--name', spec.title,
      spec.systemPrompt.mode === 'replace' ? '--system-prompt-file' : '--append-system-prompt-file', files.prompt, '--system-prompt-snapshot', 'off',
      '--tools', profile.builtinTools.join(','), '--allowedTools', profile.allowedTools.join(','),
      ...profile.disallowedTools.length ? ['--disallowedTools', profile.disallowedTools.join(',')] : [],
      ...CLI_ISOLATION_ARGS, '--mcp-config', files.mcp, '--settings', files.settings, ...pluginDir ? ['--plugin-dir', pluginDir] : []]
  }
  /** A session can be resumed once Claude Code has written its transcript, or once this process has sent it a message. */
  private async hasConversation(sessionId: string): Promise<boolean> {
    return (this.transcripts.get(sessionId)?.length ?? 0) > 0 || await this.findTranscript(sessionId) !== undefined
  }
  private async findTranscript(sessionId: string): Promise<string | undefined> {
    const projects = join(this.configDir, 'projects')
    const dirs = await readdir(projects).catch(() => [] as string[])
    for (const dir of dirs) {
      const file = join(projects, dir, `${sessionId}.jsonl`)
      if (await stat(file).then(info => info.isFile(), () => false)) return file
    }
    return undefined
  }
  private async readTranscript(file: string): Promise<TranscriptEntry[]> {
    const entries: TranscriptEntry[] = []
    for (const line of (await readFile(file, 'utf8')).split('\n')) {
      const frame = parseFrame(line)
      if (!frame || (frame.type !== 'user' && frame.type !== 'assistant') || frame.isSidechain === true) continue
      const text = flatText((frame.message as { content?: unknown } | undefined)?.content)
      if (!text) continue
      entries.push({ ...typeof frame.uuid === 'string' ? { uuid: frame.uuid } : {}, role: frame.type, text,
        at: typeof frame.timestamp === 'string' ? frame.timestamp : this.now().toISOString() })
    }
    return entries
  }
}
