/** Probes repository and account CLIs, configures the worker execution environment and command shims, and tracks setup readiness. */
import type { BackendEvent } from '../backend/types.ts'
import { UserError } from '../core/index.ts'
import { SETUP_FIELDS, resolveDeployment, resolveFeishuBot, workerProbe, type Deployment, type Machine, type Probe } from '../deployment.ts'
import type { Subprocess } from '../infra/subprocess.ts'
import { agentVariables, applyEnvironment, verifyEnvironment, withoutDirectory, workerBin, writeEnvironment } from '../infra/environment.ts'
import type { Settings, SettingsBlock } from '../policy.ts'
import { SetupError, type SetupProblem } from '../setup.ts'

export interface SetupHost {
  readonly subprocess: Subprocess
  readonly logger: Pick<Console, 'warn'>
  /** The `claude` command whose version setup checks; undefined skips the check (the SDK backend runs its bundled one). */
  readonly claude?: readonly string[] | undefined
  readonly machine: Machine
  readonly lifetime: AbortSignal
  restart(): void
}

/**
 * Oldest Claude Code the backend works with, the latest of what it relies on: `Write(*)`/`Edit(*)` pre-approving only the working
 * directories (2.1.317; before, they equal the bare name and approve any path), `permissions.blockWritesOutsideWorkingDirectories`
 * (2.1.314), `-p` Manual mode (2.1.302), `--permission-prompts` (2.1.259), `--system-prompt-snapshot` (2.1.257, changelog 2.1.267),
 * worktree commits under the sandbox (2.1.257), `sandbox.failIfUnavailable` (2.1.83), `sandbox.filesystem.allowRead` (2.1.77).
 * Versions from the permissions and settings docs and the changelog; the sandbox, `CLAUDE_CODE_TMPDIR` and `enableWeakerNetworkIsolation` were measured only on 2.1.341 (docs/evidence), so that is the minimum.
 */
export const CLAUDE_MINIMUM = '2.1.341'
const versionOf = (text: string): number[] | undefined => /(\d+)\.(\d+)\.(\d+)/.exec(text)?.slice(1).map(Number)
const older = (a: number[], b: number[]): boolean => { for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i]! < b[i]!; return false }
/** Checks that `claude --version` runs and is at least `CLAUDE_MINIMUM`. */
export async function checkClaude(probe: Probe, command: readonly string[]): Promise<string> {
  const output = await probe([...command, '--version']).catch((error: unknown) => {
    throw new SetupError('claudeMissing', { command: command.join(' '), output: error instanceof Error ? error.message : String(error) })
  })
  const version = versionOf(output)
  if (!version) throw new SetupError('claudeMissing', { command: command.join(' '), output: output.trim() })
  if (older(version, versionOf(CLAUDE_MINIMUM)!)) throw new SetupError('claudeTooOld', { version: version.join('.'), minimum: CLAUDE_MINIMUM })
  return version.join('.')
}
/** A session failure that says Claude Code would not run on the subscription login (W0 #4, PORT-PLAN 3.3). */
const SIGNED_OUT = /api_key_source|authentication_failed|oauth_org_not_allowed|Not logged in/i

const setupFields = (settings: Settings) =>
  JSON.stringify(Object.entries(SETUP_FIELDS).map(([id, keys]) => keys.map(key => settings.sources[id]?.config[key] ?? '')))
export const setupChanged = (before: Settings, after: Settings): boolean => setupFields(before) !== setupFields(after)

/**
 * Resolves the target repository, GitHub account, and optional Feishu bot by probing CLIs, then writes and applies the isolated git and shim environment used by worker processes.
 * `Runtime` runs it at startup to gate orchestration readiness, while `Settings` uses it to validate account changes, update blocked command shims, and schedule restarts.
 */
export class Setup {
  private resolved?: Deployment
  problem?: SetupProblem
  feishuProblem?: SetupProblem
  /** PATH with the worker shim directory removed so the host's own CLI calls invoke the real binaries. */
  private readonly path: string
  /** Environment variables pointing agent subprocesses at the isolated git config and command shims. */
  private readonly variables: Record<string, string | undefined>
  private restoreEnvironment?: () => void
  constructor(private readonly host: SetupHost) {
    this.path = withoutDirectory(process.env.PATH ?? '', workerBin(host.machine.stateDir))
    this.variables = agentVariables(host.machine.stateDir)
  }
  /** Host command environment with agent git variables applied and the worker shim directory excluded from PATH. */
  get commandEnvironment(): Record<string, string | undefined> { return { ...this.variables, PATH: this.path } }
  get deployment(): Deployment {
    if (!this.resolved) throw new Error(`claude-superagent is waiting for setup: ${this.problem?.detail ?? 'setup has not run'}`)
    return this.resolved
  }
  configured(): boolean { return this.resolved !== undefined }
  /** Resolve deployment accounts and apply the worker environment, recording `SetupError` failures in `problem`/`feishuProblem` and rethrowing unexpected errors. */
  async run(settings: Settings): Promise<boolean> {
    try { this.resolved = await this.resolve(settings); return true }
    catch (error) {
      if (!(error instanceof SetupError)) throw error
      this.problem = error.problem
      return false
    }
  }
  /**
   * Records `claudeSignedOut` when a CLI session shows Claude Code is not on the subscription login: the CLI backend ends a session whose
   * first init reports an `apiKeySource` other than `none` (`api_key_source`), and a signed-out CLI fails its turn with `authentication_failed`.
   */
  observe(event: BackendEvent): void {
    const error = event.type === 'exited' ? event.error : event.type === 'turn-ended' ? event.result.error : undefined
    if (!error || !SIGNED_OUT.test(`${error.code ?? ''} ${error.message}`) || this.problem?.code === 'claudeSignedOut') return
    this.problem = new SetupError('claudeSignedOut', { output: error.message }).problem
    this.host.logger.warn(`claude-superagent: ${this.problem.detail}`)
  }
  /** Trigger a restart to re-run setup, refusing if setup and Feishu are already healthy so running assignments are not interrupted. */
  check(): void {
    if (this.configured() && !this.feishuProblem) throw new UserError('setupComplete')
    this.restart()
  }
  /** Defer the restart to the next macrotask so the current HTTP or tool caller receives its response first. */
  restart(): void { setTimeout(this.host.restart, 0) }
  /** Verify account CLIs for a modified source block before saving, ignoring setup errors belonging to other blocks. */
  async checkAccounts(block: SettingsBlock, settings: Settings): Promise<void> {
    const { machine } = this.host
    const check = block === 'source:feishu' ? resolveFeishuBot(machine, settings.sources.feishu?.config, this.probe())
      : resolveDeployment(machine, settings.sources.github?.config, this.probe())
    await check.catch((error: unknown) => { if (!(error instanceof SetupError) || error.place === block.slice(7)) throw error })
  }
  async blockCommands(blocked: readonly string[]): Promise<void> {
    if (this.resolved) await writeEnvironment(this.resolved, blocked)
  }
  restore(): void { this.restoreEnvironment?.(); this.restoreEnvironment = undefined }
  /** Probes CLIs the way worker shells run them, using `stateDir` as `cwd` since it exists even before the repository clone is valid. */
  private probe() {
    const { subprocess, machine, lifetime } = this.host
    return workerProbe(subprocess, machine.stateDir, machine.stateDir, lifetime)
  }
  private async resolve(settings: Settings): Promise<Deployment> {
    const { subprocess, logger, claude, machine, lifetime } = this.host
    const probe = this.probe()
    if (claude) await checkClaude(probe, claude)
    const deployment = await resolveDeployment(machine, settings.sources.github?.config, probe)
    const feishu = await resolveFeishuBot(machine, settings.sources.feishu?.config, probe).catch((error: unknown) => {
      if (!(error instanceof SetupError)) throw error
      this.feishuProblem = error.problem
      logger.warn(`claude-superagent leaves Feishu out: ${error.message}`)
      return undefined
    })
    const resolved = { ...deployment, ...(feishu ? { feishu } : {}) }
    const machineProblem = (error: unknown): never => {
      if (error instanceof SetupError) throw error
      throw new SetupError('environmentFailed', { output: error instanceof Error ? error.message : String(error) })
    }
    await writeEnvironment(resolved, settings.executor.blockedCommands).catch(machineProblem)
    this.restoreEnvironment = applyEnvironment(this.variables, machine.stateDir, this.path)
    await verifyEnvironment(resolved, subprocess, lifetime).catch((error: unknown) => {
      this.restore()
      machineProblem(error)
    })
    return resolved
  }
}
