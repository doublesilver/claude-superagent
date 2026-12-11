/** Application composition root and lifecycle manager for claude-superagent. */
import { mkdirSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { lockSync } from 'proper-lockfile'
import type { ClaudeBackend, TranscriptEntry } from '../backend/types.ts'
import { Engine, key, type EngineForSettings, type ReceiveResult, type Ticket, type Trigger } from '../core/index.ts'
import { settingsPolicy } from '../policy.ts'
import { SourceRegistry } from '../sources/registry.ts'
import { Commands } from '../infra/commands.ts'
import { agentVariables, withoutDirectory, workerBin } from '../infra/environment.ts'
import type { Subprocess } from '../infra/subprocess.ts'
import type { Deployment, Machine } from '../deployment.ts'
import { environmentOf, ticketEnvironment, type Variable } from './execution-environment.ts'
import type { SetupProblem } from '../setup.ts'
import { ClaudeExecutor, sourceTrigger } from '../executor/claude.ts'
import { MasterAssessor } from './assessment.ts'
import { KV } from '../kv.ts'
import { Store } from './store.ts'
import { evalsHealth } from './views/overview.ts'
import { TextCache } from './cache.ts'
import { Effects } from './effects.ts'
import { Prompts } from './prompts.ts'
import type { HttpHost } from './http.ts'
import type { ModelCatalog } from './api.ts'
import type { LinkTarget } from './views/records.ts'
import { candidateCard, repliedTo, sourceLink, type LinkHost } from './links.ts'
import { eventNotice, followupNotice } from './notices.ts'
import { pullEndNotices } from '../sources/github-pull.ts'
import { HealthBoard } from '../infra/health.ts'
import { Outbox } from './outbox.ts'
import { Passes } from './passes.ts'
import { Setup } from './setup.ts'
import { feishuSettings } from '../sources/feishu.ts'
import { health, type Health, type SourceContext, type SourceHost } from '../sources/host.ts'
import { Sessions } from './sessions.ts'
import { Settings, migrateSettings } from './settings.ts'
import { EFFORTS } from './role-models.ts'
import { sourceContextOf, type SourceContextDeps } from './source-context.ts'
import type { ResourceHost } from './resources.ts'
import { mainTools, type MainToolsHost } from './tools/main.ts'
import { executorTools, type ExecutorToolsHost } from './tools/executor.ts'

/**
 * Host variables a session's child process gets, besides the worker git variables; W0 found Claude Code cannot log in without `USER`.
 * `CLAUDE_CONFIG_DIR`, when the host sets it, is where the login and the transcripts the backend reads live.
 */
export const SESSION_ENV: readonly string[] = ['PATH', 'HOME', 'USER', 'LANG', 'TMPDIR', 'CLAUDE_CONFIG_DIR']
/** How many transcript entries a resource read loads at most. */
const TRANSCRIPT_LIMIT = 10_000

/** What the composition root (`src/main.ts`, or a test) gives the Runtime. */
export interface RuntimeOptions {
  /** The Claude backend every session runs on; its owner disposes it after `stop`. */
  readonly backend: ClaudeBackend
  /** Runs setup probes, prepare commands and other worker commands. */
  readonly subprocess: Subprocess
  readonly machine: Machine
  /** The configuration's default role models (`models.orchestrator`, `models.worker`), read on each session start; default opus and sonnet. */
  models?(): { orchestrator: string; worker: string }
  /** Starts the Runtime again (a new instance) after an account change; default does nothing. */
  restart?(): void
  /** Default `console`. */
  readonly logger?: Pick<Console, 'info' | 'warn' | 'error'>
  /** The `claude` command setup checks the version of; undefined skips that check. */
  readonly claude?: readonly string[]
  /** The host environment session variables are taken from (`SESSION_ENV`); default `process.env`. */
  readonly environment?: NodeJS.ProcessEnv
}
const now = (): string => new Date().toISOString()

/**
 * Composition root of claude-superagent that connects `Store`, `Setup`, `Engine`, `SourceRegistry`, `Effects`, `Outbox`, `Passes`,
 * `Sessions`, `Settings`, `Prompts`, `ClaudeExecutor`, and `MasterAssessor` on one `ClaudeBackend`, wired by hand.
 * It is the `SourceHost` that Source plugins `register` with, serves the management API through `httpHost()`, and coordinates
 * startup, setup checks and graceful shutdown. Locks the state directory before opening SQLite so concurrent processes cannot
 * corrupt or double-migrate state.
 */
export class Runtime implements SourceHost {
  readonly store: Store
  readonly setup: Setup
  readonly prompts: Prompts
  readonly effects: Effects
  readonly sources: SourceRegistry
  readonly commands: Commands
  readonly sessions: Sessions
  readonly settings: Settings
  readonly executor: ClaudeExecutor
  readonly assessor: MasterAssessor
  readonly outbox: Outbox
  readonly engine: Engine
  readonly passes: Passes
  readonly ready: Promise<void>
  private readonly board = new HealthBoard()
  private readonly runtimeHealth = this.board.claim('runtime', { state: 'starting', detail: '' })
  readonly masterId: string
  private readonly sourceLinks = new TextCache(200_000)
  private readonly stopped = new AbortController()
  private readonly disposers: (() => void)[] = []
  readonly machine: Machine
  readonly backend: ClaudeBackend
  private readonly logger: Pick<Console, 'info' | 'warn' | 'error'>
  private releaseLock?: () => Promise<void>
  private closingFlag = false
  private stopping?: Promise<void>
  private readonly sourceDeps: SourceContextDeps
  private readonly toolHost: MainToolsHost & ExecutorToolsHost
  /** Non-zero while a main-Session tool is executing an Engine command, suppressing self-triggered domain event notices. */
  private quiet = 0
  constructor(private readonly options: RuntimeOptions) {
    const runtime = this
    const { machine, backend, subprocess } = options
    this.machine = machine
    this.backend = backend
    const logger = this.logger = options.logger ?? console
    const restart = options.restart ?? (() => {})
    // Lock the state directory before opening the database so another process cannot migrate or write concurrently.
    mkdirSync(machine.stateDir, { recursive: true, mode: 0o700 })
    // Another process may own the state directory now. Aborting `lifetime` alone would leave the sessions running, since a session
    // ignores that signal once started, so the Runtime stops as a whole and closes them.
    const compromised = (error: Error) => {
      this.runtimeHealth.set({ state: 'error', detail: error.message })
      void this.stop().catch((failure: unknown) => { logger.error(`claude-superagent could not stop after losing its lock: ${String(failure)}`) })
    }
    const release = lockSync(machine.stateDir, { stale: 30_000, onCompromised: compromised })
    this.releaseLock = async () => { release() }
    let opened: Store | undefined
    try {
      const report = (error: unknown) => { logger.warn(`claude-superagent: ${String(error)}`) }
      const store = opened = this.store = new Store(join(machine.stateDir, 'orchestrator.sqlite'), report)
      const setup = this.setup = new Setup({ subprocess, logger, claude: options.claude, machine, lifetime: this.lifetime, restart })
      const deployed = () => setup.configured()
        ? environmentOf({ deployment: setup.deployment, sources: this.sources, settings: store.settings() }) : undefined
      const feishu = () => setup.configured() && !!setup.deployment.feishu
      const prompts = this.prompts = new Prompts(store, () => machine.promptMaxChars.get(), deployed, feishu)
      const masterId = this.masterId = store.get(KV.runtime.masterId) ?? `orchestrator-${key(machine.stateDir)}`
      store.set(KV.runtime.masterId, masterId)
      // Role models saved before the port may name an effort `--effort` does not take.
      const saved = store.settings(), migrated = migrateSettings(saved)
      if (migrated !== saved) store.saveSettings(migrated)
      const commands = this.commands = new Commands(() => setup.deployment, setup.commandEnvironment, this.lifetime)
      const board = this.board
      const effects = this.effects = new Effects(store, board)
      const sources = this.sources = new SourceRegistry(() => store.settings(), board, kind => {
        // Sync source member lists once startup completes when a source plugin loads dynamically.
        if (kind.policy?.sync) void this.ready?.then(() => this.settings.syncable().includes(kind.kind) ? this.settings.sync(kind.kind) : undefined)
          .catch(() => { /* sync() records its failure in health. */ })
        return () => {}
      })
      const links: LinkHost = { store, links: this.sourceLinks, commands, sources, lifetime: this.lifetime }
      const link = (trigger: Trigger, signal?: AbortSignal) => sourceLink(links, trigger, signal)
      const environment = (ticket: Ticket) => this.ticketEnvironment(ticket)
      const resources: ResourceHost = { store, pages: new TextCache(4_000_000), prompts, commands, masterId,
        transcript: key => this.transcript(key), models: () => this.models(),
        promptVersion: id => this.sessions.promptVersion(id), mayRead: (id, revision) => this.sessions.mayRead(id, revision),
        feishuPageSize: () => feishuSettings(sources).readPageSize, sourceLink: link }
      const sessions = this.sessions = new Sessions({ backend, store, prompts, effects, health: board.claim('models'), masterId,
        lifetime: this.lifetime, stateDir: machine.stateDir, closing: () => this.closing(), environment,
        models: () => this.roleModels(), env: () => this.sessionEnv(),
        tools: (_key, ticket) => ticket ? executorTools(this.toolHost, ticket) : mainTools(this.toolHost) })
      const policyChanged: EngineForSettings['policyChanged'] = (from, to, effects) => { this.engine.policyChanged(from, to, effects) }
      this.settings = new Settings({ store, sources, engine: { policyChanged }, health: board, lifetime: this.lifetime, sessions,
        sourceHost: this, setup, requestPass: () => { this.passes.request() } })
      this.executor = new ClaudeExecutor({ backend, subprocess, get engine() { return runtime.engine }, store, effects, health: board.claim('worker'), machine,
        lifetime: this.lifetime, sessions, closing: () => this.closing(), paused: () => this.paused(), environment, sourceLink: link,
        repliedTo: trigger => repliedTo({ store, sources }, trigger) })
      this.assessor = new MasterAssessor({ get engine() { return runtime.engine }, commands, get deployment() { return setup.deployment }, effects,
        settings: () => store.settings(), paused: () => this.paused(), held: () => sessions.hold.active(), threadContext: trigger => sources.threadContext(trigger),
        deliver: (id, text) => sessions.prompt(masterId, id, text, 'steer'), candidateCard: candidate => candidateCard(links, candidate) })
      const outbox = this.outbox = new Outbox({ store, effects, sources, commands, paused: () => this.paused() })
      const { assessor, executor } = this
      const policy = () => settingsPolicy(store.settings(), sources)
      const engine = this.engine = new Engine({ repo: store, scope: sources, policy, assessor, executor,
        outbox, prepareTicket: (ticket, outcome) => executor.prepare(ticket, outcome), held: () => sessions.hold.active(), emit: event => {
          // Notify the main Session only about domain events it did not initiate itself.
          const notice = this.quiet ? undefined : eventNotice(event, id => store.tickets.get(id))
          if (notice) sessions.notify(...notice)
          // A person's message that reached an open ticket is the ticket's; the main Session hears of it in the same transaction,
          // and of one for an ended ticket once it resumes, unless it routed the message there itself.
          const followed = !this.quiet && (event.type === 'trigger.received' || event.type === 'ticket.resumed' || event.type === 'trigger.followup')
          const followup = followed ? followupNotice(store, sources, event.data.triggerId) : undefined
          if (followup) sessions.relay(followup.id, followup.text)
          // Notify the ticket's conversations whenever it ends via a pull request.
          const ended = event.type === 'ticket.ended' ? store.tickets.get(event.data.ticketId) : undefined
          if (ended && setup.configured()) {
            const request = store.triggers.get(ended.origin.triggerId)?.text ?? ''
            for (const message of pullEndNotices(ended, request, setup.deployment.repository)) outbox.send(message)
          }
        } })
      // Update the `evals` health entry on every pass if an evaluation failed as unavailable within the last hour.
      const evals = board.claim('evals', { state: 'ready', detail: 'No unavailable Eval in the last hour' })
      const evaluateDue = () => { engine.evaluateDue(); evals.set(evalsHealth(store)) }
      const passes = this.passes = new Passes({ engine: { receive: trigger => engine.receive(trigger), evaluateDue }, effects,
        health: this.runtimeHealth, lifetime: this.lifetime, configured: () => setup.configured(), closing: () => this.closing() })
      this.sourceDeps = { store, engine, outbox, commands, sources, get ready() { return runtime.ready },
        get deployment() { return setup.deployment }, configured: () => setup.configured(),
        get setupProblem() { return setup.problem }, get feishuProblem() { return setup.feishuProblem }, receive: trigger => passes.receive(trigger) }
      this.toolHost = { logger, engine, store, prompts, sessions, settings: this.settings, assessor, resources,
        get github() { return runtime.context({ kind: 'github', health: ['github'] }) },
        requestPass: () => { passes.request() }, sendReplies: () => outbox.sent(),
        quietly: run => { this.quiet++; try { return run() } finally { this.quiet-- } } }
      this.ready = this.initialize()
    } catch (error) {
      // Release the database and state lock if initialization fails so an in-process restart can reacquire them.
      try { opened?.close() } finally { release() }
      throw error
    }
  }
  get health(): Readonly<Record<string, Health>> { return this.board.all }
  /** Aborted when claude-superagent stops or loses its state directory lock, cancelling running reads and subprocesses. */
  get lifetime(): AbortSignal { return this.stopped.signal }
  context(kind: { kind: string; health: readonly string[] }): SourceContext { return sourceContextOf(this.sourceDeps, kind) }
  /** Resolved deployment; throws while waiting for setup (`!configured()`). */
  get deployment(): Deployment { return this.setup.deployment }
  configured(): boolean { return this.setup.configured() }
  get setupProblem(): SetupProblem | undefined { return this.setup.problem }
  /** Why the Feishu bot is unavailable even though the Feishu Source configures a CLI. */
  get feishuProblem(): SetupProblem | undefined { return this.setup.feishuProblem }
  links(): LinkTarget {
    const resolved = this.setup.configured() ? this.setup.deployment : undefined
    const links = resolved ? { repository: resolved.repository, ...(resolved.feishu ? { feishu: resolved.feishu } : {}) } : {}
    return channel => this.sources.link(channel, links)
  }
  ticketEnvironment(ticket: Ticket): Variable[] {
    const trigger = sourceTrigger(this, ticket)
    const { setup: { deployment }, sources } = this
    return ticketEnvironment({ deployment, sources, settings: this.store.settings(), ticket, ...trigger ? { trigger } : {} })
  }
  checkSetup(): void { this.setup.check() }
  /**
   * The complete environment of a session's child process: `SESSION_ENV` from the host and the worker git variables, with the
   * worker shims first on PATH. Nothing else is inherited, so `ANTHROPIC_API_KEY` (which would bill a key instead of the
   * subscription login) and tokens never reach a session.
   */
  sessionEnv(): Record<string, string> {
    const source = this.options.environment ?? process.env, shims = workerBin(this.machine.stateDir)
    const env: Record<string, string> = {}
    for (const name of SESSION_ENV) { const value = source[name]; if (value !== undefined) env[name] = value }
    for (const [name, value] of Object.entries(agentVariables(this.machine.stateDir))) if (value !== undefined) env[name] = value
    env.PATH = [shims, withoutDirectory(source.PATH ?? '', shims)].filter(Boolean).join(delimiter)
    return env
  }
  private roleModels(): { orchestrator: string; worker: string } {
    return this.options.models?.() ?? { orchestrator: 'opus', worker: 'sonnet' }
  }
  /** The models the backend offers, in the panel's catalog shape, with the orchestrator's default model as the default. */
  async models(): Promise<ModelCatalog> {
    const models = await this.backend.models()
    const efforts = EFFORTS.map(id => ({ id, name: id }))
    return { groups: [{ id: 'anthropic', name: 'Claude', models: models.map(model => ({ id: model.id, name: model.label, reasoning: { efforts } })) }],
      default: { provider: 'anthropic', model: this.roleModels().orchestrator } }
  }
  /** The Claude transcript of session `key`, oldest first; empty while the session never started. */
  async transcript(key: string): Promise<readonly TranscriptEntry[]> {
    const sessionId = this.store.get(KV.sessions.claude(key))
    return sessionId ? this.backend.transcript(sessionId, 0, TRANSCRIPT_LIMIT) : []
  }
  receive(trigger: Trigger): ReceiveResult { return this.passes.receive(trigger) }
  idle(): Promise<void> { return this.passes.idle() }
  pump(): Promise<void> { return this.passes.pump() }
  sendReplies(): Promise<void> { return this.outbox.sent() }
  private closing(): boolean { return this.closingFlag }
  /** Hold evaluation, dispatch, and outbound delivery while paused or awaiting setup; sources still record incoming triggers. */
  private paused(): boolean { return !this.setup.configured() || this.store.settings().paused }
  private async initialize(): Promise<void> {
    // A signed-out CLI shows on the first session it ends, which setup reports where the operator fixes it.
    if (this.backend.kind === 'cli') this.disposers.push(this.backend.on(event => { this.setup.observe(event) }))
    if (!await this.setup.run(this.store.settings())) {
      this.runtimeHealth.set({ ...health('paused', 'setupPending'), at: now() })
      return
    }
    this.sessions.install()
    this.executor.install()
    // An empty directory of its own: its sandboxed Bash may write its working directory, and the state directory holds the database,
    // the git configuration the host's own git reads, and the skills every session loads.
    const routerCwd = join(this.machine.stateDir, 'router-cwd')
    mkdirSync(routerCwd, { recursive: true, mode: 0o700 })
    await this.sessions.ensure(this.masterId, routerCwd, 'claude-superagent orchestrator', 'orchestrator')
    for (const id of this.settings.syncable()) await this.settings.sync(id).catch(() => { /* sync() records its failure in health. */ })
    // If stop() was called while awaiting setup, session creation, or policy sync, do not start background loops.
    if (this.closing()) return
    this.executor.resume()
    this.passes.start()
    this.effects.start()
    this.runtimeHealth.set({ state: 'ready', detail: 'Orchestrator is ready', at: now() })
  }
  /** What the management API serves; `ManagementServer` takes it. */
  httpHost(): HttpHost {
    const runtime = this
    const { store, sources, prompts, sessions, settings, engine, executor, machine, masterId, ready, sourceLinks, setup, passes } = this
    return { store, sources, prompts, sessions, settings, engine, executor, machine, masterId, ready, sourceLinks,
      get health() { return runtime.health },
      get deployment() { return setup.deployment },
      get setupProblem() { return setup.problem }, get feishuProblem() { return setup.feishuProblem },
      configured: () => setup.configured(), links: () => runtime.links(), ticketEnvironment: ticket => runtime.ticketEnvironment(ticket),
      checkSetup: () => { setup.check() }, requestPass: () => { passes.request() }, models: () => runtime.models(), transcript: key => runtime.transcript(key) }
  }
  /** Idempotent stop; concurrent or repeated calls share the same shutdown promise. */
  stop(): Promise<void> { return this.stopping ??= this.shutdown() }
  private async shutdown(): Promise<void> {
    this.closingFlag = true; const passes = this.passes.stop(); this.stopped.abort()
    try {
      this.assessor.stop()
      await Promise.allSettled([passes, this.effects.drain()])
      // The workers' sessions close with their background tasks: a task's end would start a turn after the host stopped listening.
      await this.executor.shutdown()
      await this.backend.get(this.masterId)?.close({ graceMs: 5000 }).catch(() => {})
      this.executor.dispose()
      this.sessions.dispose()
      for (const dispose of this.disposers.reverse()) dispose()
    } finally {
      // Close the database before releasing the directory lock so another process cannot open the database mid-write; a compromised lock may already be released.
      this.setup.restore()
      try { this.store.close() } finally {
        const unreleased = (error: unknown) => { this.logger.warn(`claude-superagent could not release its state directory lock: ${String(error)}`) }
        await this.releaseLock?.().catch(unreleased)
      }
    }
  }
}
