/** The process entry (`src/main.ts`) wiring and the library entry's exports, with the Runtime, server, backend and Sources stubbed. */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { RuntimeOptions } from '../src/app/runtime.ts'

// Stubs capture what main() builds: each Runtime with its options, the servers, the CLI backend's options and the Sources.
const made = vi.hoisted(() => ({ runtimes: [] as { options: RuntimeOptions; stop: ReturnType<typeof vi.fn> }[], servers: [] as { close: ReturnType<typeof vi.fn> }[],
  backends: [] as { options: unknown; dispose: ReturnType<typeof vi.fn> }[], sdkBackends: [] as { options: unknown }[], sources: [] as string[] }))
vi.mock('../src/app/runtime.ts', () => ({ Runtime: class {
  ready = Promise.resolve()
  stop = vi.fn(async () => {})
  constructor(readonly options: RuntimeOptions) { made.runtimes.push(this) }
  configured() { return true }
  httpHost() { return {} }
} }))
vi.mock('../src/app/server.ts', () => ({ ManagementServer: class {
  port = 4317
  close = vi.fn(async () => {})
  constructor() { made.servers.push(this) }
  async listen() {}
} }))
vi.mock('../src/backend/cli.ts', () => ({ CliBackend: class {
  dispose = vi.fn(async () => {})
  constructor(readonly options: unknown) { made.backends.push(this) }
} }))
vi.mock('../src/backend/sdk.ts', () => ({ SdkBackend: class {
  dispose = vi.fn(async () => {})
  constructor(readonly options: unknown) { made.sdkBackends.push(this) }
} }))
vi.mock('../src/sources/github.ts', () => ({ register: () => { made.sources.push('github'); return async () => {} } }))
vi.mock('../src/sources/feishu.ts', () => ({ register: () => { made.sources.push('feishu'); return async () => {} } }))
const { main, INSTALL_DIR } = await import('../src/main.ts')
const { DEFAULT_ALLOWED_DOMAINS, defaultAgentSecretPaths } = await import('../src/backend/profiles.ts')

let directory: string
let file: string
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'main-'))
  file = join(directory, 'config.json')
  made.runtimes.length = 0; made.servers.length = 0; made.backends.length = 0; made.sdkBackends.length = 0; made.sources.length = 0
  vi.spyOn(console, 'info').mockImplementation(() => {})
})
afterEach(() => { vi.restoreAllMocks(); rmSync(directory, { recursive: true, force: true }) })
const write = (config: Record<string, unknown>) => { writeFileSync(file, JSON.stringify({ stateDir: join(directory, 'state'), ...config })) }
/** Starts main() and waits until its first Runtime exists; `exit` is wrapped so awaiting this does not wait for main() to end. */
async function started(argv = ['--config', file]) {
  const exit = main(argv)
  await vi.waitFor(() => { expect(made.servers.length).toBeGreaterThan(0) })
  return { exit }
}

it('reads a limit changed in the configuration file without a restart', async () => {
  write({ limits: { promptMaxChars: 5000 } })
  const { exit } = await started()
  const { machine } = made.runtimes.at(-1)!.options
  expect(machine.promptMaxChars.get()).toBe(5000)
  write({ limits: { promptMaxChars: 12000 } })
  expect(machine.promptMaxChars.get()).toBe(12000)
  expect(made.runtimes).toHaveLength(1)
  process.emit('SIGTERM')
  expect(await exit).toBe(0)
})

it('wires the CLI backend on claudePath, the configured role models, and the Feishu Source only when enabled', async () => {
  write({ backend: 'cli', claudePath: '/opt/claude/bin/claude', models: { orchestrator: 'haiku' }, sources: { feishu: { enabled: true } } })
  const { exit } = await started()
  // The configuration file is a secret, and it and the installation (whose hook runs unsandboxed on every Bash call) are not writable (C1, H2).
  expect(made.backends.map(backend => backend.options)).toEqual([{ stateDir: join(directory, 'state'), command: ['/opt/claude/bin/claude'], idleTtlMs: 120000,
    secretPaths: [file], protectedPaths: [INSTALL_DIR, file], allowedDomains: [...DEFAULT_ALLOWED_DOMAINS], agentSecretPaths: defaultAgentSecretPaths(), attribution: false }])
  const { options } = made.runtimes.at(-1)!
  expect(options).toMatchObject({ claude: ['/opt/claude/bin/claude'], logger: console })
  expect(options.models!()).toEqual({ orchestrator: 'haiku', worker: 'sonnet' })
  expect(made.sources).toEqual(['github', 'feishu'])
  process.emit('SIGINT')
  expect(await exit).toBe(0)
  // A stop closes the server and the Runtime, then the backend's sessions.
  expect([made.servers[0]!.close.mock.calls.length, made.runtimes[0]!.stop.mock.calls.length, made.backends[0]!.dispose.mock.calls.length]).toEqual([1, 1, 1])
})

it('passes the isolation section to the CLI backend: extra secret paths and the host allowlist', async () => {
  write({ isolation: { extraDenyPaths: ['/srv/keys'], allowedDomains: ['github.com'], agentSecretPaths: ['/srv/agent/gh'] }, attribution: true })
  const { exit } = await started()
  expect(made.backends[0]!.options).toMatchObject({ secretPaths: [file, '/srv/keys'], allowedDomains: ['github.com'], agentSecretPaths: ['/srv/agent/gh'], attribution: true })
  process.emit('SIGTERM')
  expect(await exit).toBe(0)
})

it('gives the SDK backend the same isolation settings', async () => {
  write({ backend: 'sdk', isolation: { extraDenyPaths: ['/srv/keys'] } })
  const { exit } = await started()
  expect(made.sdkBackends.map(backend => backend.options)).toEqual([{ isolation: { stateDir: join(directory, 'state'), claudeConfigDir: expect.any(String),
    denyRead: [file, '/srv/keys', join(directory, 'state', 'run')], denyWrite: [INSTALL_DIR, file], allowedDomains: [...DEFAULT_ALLOWED_DOMAINS],
    agentSecretPaths: defaultAgentSecretPaths(), attribution: false } }])
  process.emit('SIGTERM')
  expect(await exit).toBe(0)
})

it('restarts on an account change by stopping the running Runtime and starting a new one on the same backend', async () => {
  write({ sources: { feishu: { enabled: false } } })
  const { exit } = await started()
  expect(made.sources).toEqual(['github'])
  made.runtimes[0]!.options.restart!()
  await vi.waitFor(() => { expect(made.runtimes).toHaveLength(2) })
  expect(made.runtimes[0]!.stop).toHaveBeenCalledTimes(1)
  expect(made.servers[0]!.close).toHaveBeenCalledTimes(1)
  expect(made.backends).toHaveLength(1)
  process.emit('SIGTERM')
  expect(await exit).toBe(0)
  expect(made.runtimes[1]!.stop).toHaveBeenCalledTimes(1)
})

it('refuses keys of the previous configuration before starting anything', async () => {
  writeFileSync(file, JSON.stringify({ stateDir: join(directory, 'state'), github: { cli: 'gh' } }))
  await expect(main(['--config', file])).rejects.toThrow('github (now on the GitHub Source)')
  expect([made.runtimes.length, made.servers.length, made.backends.length]).toEqual([0, 0, 0])
})

it('prints its usage for --help and starts nothing', async () => {
  const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
  expect(await main(['--help'])).toBe(0)
  expect(String(out.mock.calls[0]![0])).toContain('--config <path>')
  expect(made.runtimes).toHaveLength(0)
})

it('exports the library pieces and no host plugin entry', async () => {
  const index = await import('../src/index.ts') as Record<string, unknown>
  expect(['Runtime', 'ManagementServer', 'CliBackend', 'SdkBackend', 'LocalSubprocess', 'watchConfig', 'registerGithub', 'registerFeishu']
    .filter(name => index[name] === undefined)).toEqual([])
  expect(['apply', 'inject', 'name', 'Config'].filter(name => name in index)).toEqual([])
})
