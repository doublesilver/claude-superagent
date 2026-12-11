/** Process entry (`node lib/main.js --config <path>`): loads the configuration, wires the Runtime by hand, and stops it on SIGTERM/SIGINT. */
import { mkdirSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { CliBackend } from './backend/cli.ts'
import { SdkBackend } from './backend/sdk.ts'
import type { ClaudeBackend } from './backend/types.ts'
import { configPath, watchConfig, type SuperagentConfig, type Volatile } from './config.ts'
import { machineOf } from './deployment.ts'
import { LocalSubprocess } from './infra/subprocess.ts'
import { Runtime } from './app/runtime.ts'
import { ManagementServer } from './app/server.ts'
import { register as registerFeishu } from './sources/feishu.ts'
import { register as registerGithub } from './sources/github.ts'

const USAGE = `Usage: node lib/main.js [--config <path>]

Runs claude-superagent: the management panel and API on http://127.0.0.1:<port>/, the GitHub Source, the Feishu Source when
sources.feishu.enabled, and Claude sessions on the configured backend (cli or sdk).

  --config <path>  configuration file (default ${configPath()})
  -h, --help       print this help
`
/** How long sessions get to end their turns and tasks when the process stops. */
const SESSION_GRACE_MS = 5000

/** One Runtime with its Sources and management server, as started and stopped together. */
interface Running { runtime: Runtime; server: ManagementServer; stopSources: (() => Promise<void>)[] }

/**
 * The installation: `lib/` (or `src/` in development) and its dependencies. Its `hook-bash.js` runs unsandboxed on every Bash call,
 * so no session may write here.
 */
export const INSTALL_DIR = dirname(dirname(fileURLToPath(import.meta.url)))

/**
 * Builds the backend the configuration names; the CLI backend runs `claudePath` with no API key in its environment. Both get the same
 * isolation: the configuration file is unreadable (it names `claudePath`) and, with the installation, unwritable.
 */
function backendOf(config: SuperagentConfig, configFile: string): ClaudeBackend {
  const { extraDenyPaths, allowedDomains, agentSecretPaths } = config.isolation
  const secretPaths = [configFile, ...extraDenyPaths], protectedPaths = [INSTALL_DIR, configFile], { attribution } = config
  if (config.backend === 'cli') return new CliBackend({ stateDir: config.stateDir, command: [config.claudePath], idleTtlMs: config.idleTtlMs, secretPaths, protectedPaths,
    allowedDomains, agentSecretPaths, attribution })
  return new SdkBackend({ isolation: { stateDir: config.stateDir, claudeConfigDir: process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'),
    denyRead: [...secretPaths, join(config.stateDir, 'run')], denyWrite: protectedPaths, allowedDomains, agentSecretPaths, attribution } })
}

async function boot(config: Volatile<SuperagentConfig>, configFile: string, backend: ClaudeBackend, restart: () => void): Promise<Running> {
  const current = config.get()
  const runtime = new Runtime({ backend, subprocess: new LocalSubprocess(), machine: machineOf(config), models: () => config.get().models,
    restart, logger: console, ...current.backend === 'cli' ? { claude: [current.claudePath] } : {} })
  const stopSources = [registerGithub(runtime), ...current.sources.feishu.enabled ? [registerFeishu(runtime)] : []]
  const server = new ManagementServer(runtime.httpHost(), { panelDir: fileURLToPath(new URL('./panel/', import.meta.url)), port: current.port, configFile })
  try { await server.listen() } catch (error) {
    await Promise.allSettled([...stopSources.map(stop => stop()), runtime.stop()])
    throw error
  }
  console.info(`claude-superagent: management panel on http://127.0.0.1:${server.port}/`)
  void runtime.ready.then(() => {
    console.info(runtime.configured() ? 'claude-superagent ready' : `claude-superagent is waiting for setup: ${runtime.setupProblem?.detail ?? ''}`)
  }, (error: unknown) => { console.error(`claude-superagent failed to start: ${String(error)}`) })
  return { runtime, server, stopSources }
}
async function halt({ runtime, server, stopSources }: Running): Promise<void> {
  await server.close()
  await Promise.allSettled(stopSources.map(stop => stop()))
  await runtime.stop()
}

/** Runs until SIGTERM or SIGINT; resolves with the exit code. */
export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  const { values } = parseArgs({ args: [...argv], options: { config: { type: 'string' }, help: { type: 'boolean', short: 'h' } } })
  if (values.help) { process.stdout.write(USAGE); return 0 }
  const configFile = values.config ?? configPath()
  const config = watchConfig(configFile, error => { console.warn(`claude-superagent keeps its last good configuration: ${error.message}`) })
  mkdirSync(config.get().stateDir, { recursive: true, mode: 0o700 })
  const backend = backendOf(config.get(), configFile)
  // Restarts and the final stop run one after another, so a stop never races a Runtime that is still starting.
  let chain: Promise<unknown> = Promise.resolve()
  let running: Running | undefined
  let stopping = false
  const restart = (): void => {
    chain = chain.then(async () => {
      if (stopping || !running) return
      await halt(running)
      running = await boot(config, configFile, backend, restart)
    }).catch((error: unknown) => { console.error(`claude-superagent restart failed: ${String(error)}`) })
  }
  // Listen before booting, so a signal that arrives while the Runtime starts still stops it cleanly; a second one ends the process at once.
  let received: ((signal: NodeJS.Signals) => void) | undefined
  const signalled = new Promise<NodeJS.Signals>(resolve => { received = resolve })
  const onSignal = (signal: NodeJS.Signals): void => {
    if (!stopping) { received!(signal); return }
    process.exit(1)
  }
  process.on('SIGTERM', onSignal); process.on('SIGINT', onSignal)
  try {
    running = await boot(config, configFile, backend, restart)
    const signal = await signalled
    stopping = true
    console.info(`claude-superagent: ${signal}, stopping`)
    await chain
    if (running) await halt(running)
    await backend.dispose(SESSION_GRACE_MS)
    return 0
  } finally { process.off('SIGTERM', onSignal); process.off('SIGINT', onSignal) }
}

if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
  main().then(code => { process.exit(code) }, (error: unknown) => { console.error(String(error instanceof Error ? error.stack ?? error.message : error)); process.exit(1) })
}
