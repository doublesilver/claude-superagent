import { mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DEFAULT_ALLOWED_DOMAINS, defaultAgentSecretPaths } from '../src/backend/profiles.ts'
import { configPath, loadConfig, parseConfig, watchConfig } from '../src/config.ts'

let dir: string
let file: string
const write = (value: unknown): void => {
  writeFileSync(file, JSON.stringify(value))
  // Force a distinct mtime: two writes inside one timestamp tick would look unchanged.
  const later = new Date(statSync(file).mtimeMs + 5000)
  utimesSync(file, later, later)
}
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'config-')); file = join(dir, 'config.json') })
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

describe('configuration file', () => {
  it('takes the plan\'s defaults from an empty or missing file', () => {
    const config = loadConfig(join(dir, 'absent.json'))
    expect(config).toMatchObject({ port: 4317, backend: 'cli', claudePath: 'claude', idleTtlMs: 120000, models: { orchestrator: 'opus', worker: 'sonnet' },
      limits: { promptMaxChars: 100000, admissionContextMaxPages: 10, admissionContextTimeoutMs: 15000 }, sources: { feishu: { enabled: false } } })
    expect(config.stateDir).toMatch(/^\/.*claude-superagent$/)
    expect(parseConfig({})).toEqual(config)
  })
  it('rejects unknown keys at every level, naming where older keys moved', () => {
    expect(() => parseConfig({ extra: 1 })).toThrow('keys it does not use: extra')
    expect(() => parseConfig({ repository: 'acme/widgets', blockedCommands: [] })).toThrow('repository (now on the GitHub Source), blockedCommands (now in the Execution settings)')
    expect(() => parseConfig({ models: { orchestrator: 'opus', extra: 'x' } })).toThrow(/models/)
    expect(() => parseConfig({ sources: { feishu: { enabled: true, appSecret: 'x' } } })).toThrow(/sources\.feishu/)
    // There is no place to put a secret.
    expect(() => parseConfig({ anthropicApiKey: 'x' })).toThrow('anthropicApiKey')
  })
  it('rejects values outside their bounds', () => {
    for (const bad of [{ stateDir: 'relative' }, { stateDir: '~/x' }, { port: 0 }, { port: 70000 }, { backend: 'api' }, { limits: { promptMaxChars: 10 } }, { idleTtlMs: -1 }, { idleTtlMs: 1.5 }])
      expect(() => parseConfig(bad), JSON.stringify(bad)).toThrow('invalid')
  })
  it('takes extra secret paths and the sandbox host allowlist under isolation, defaulting to the built-in hosts', () => {
    expect(parseConfig({}).isolation).toEqual({ extraDenyPaths: [], allowedDomains: [...DEFAULT_ALLOWED_DOMAINS], agentSecretPaths: defaultAgentSecretPaths() })
    expect(parseConfig({ isolation: { extraDenyPaths: ['/srv/keys'], allowedDomains: ['github.com', '*.example.com', 'api.example.com:443'], agentSecretPaths: ['/srv/agent/gh'] } }).isolation)
      .toEqual({ extraDenyPaths: ['/srv/keys'], allowedDomains: ['github.com', '*.example.com', 'api.example.com:443'], agentSecretPaths: ['/srv/agent/gh'] })
    // The management API and the host's MCP server listen on loopback; a worker must not be able to reach them.
    for (const bad of [{ extraDenyPaths: ['relative'] }, { extraDenyPaths: ['~/x'] }, { allowedDomains: ['localhost'] }, { allowedDomains: ['127.0.0.1:4317'] },
      { allowedDomains: ['*'] }, { allowedDomains: ['[::1]'] }, { allowedDomains: ['app.localhost'] }, { allowedDomains: ['0.0.0.0'] }, { allowedDomains: ['http://github.com'] }, { secretPaths: [] },
      { agentSecretPaths: ['relative'] }])
      expect(() => parseConfig({ isolation: bad }), JSON.stringify(bad)).toThrow(/isolation/)
  })
  it('refuses agent secret paths that equal, contain or lie inside a default deny path, an extra deny path or the configuration file (BB-1)', () => {
    const home = homedir()
    for (const bad of [{ agentSecretPaths: [join(home, '.config', 'gh')] }, { agentSecretPaths: [join(home, '.ssh', 'x')] }, { agentSecretPaths: [home] },
      { agentSecretPaths: [configPath()] }, { extraDenyPaths: ['/srv/keys'], agentSecretPaths: ['/srv/keys/gh'] }, { extraDenyPaths: ['/srv/keys/gh'], agentSecretPaths: ['/srv/keys'] }])
      expect(() => parseConfig({ isolation: bad }), JSON.stringify(bad)).toThrow(/agentSecretPaths/)
  })
  it('leaves Claude Code\'s commit and PR attribution off unless turned on', () => {
    expect(parseConfig({}).attribution).toBe(false)
    expect(parseConfig({ attribution: true }).attribution).toBe(true)
    expect(() => parseConfig({ attribution: 'yes' })).toThrow('attribution')
  })
  it('reports unreadable JSON by file', () => {
    writeFileSync(file, '{')
    expect(() => loadConfig(file)).toThrow(`${file} is not valid JSON`)
  })
})

describe('configuration that follows its file', () => {
  it('re-reads when the file changes and keeps the state directory chosen at startup', () => {
    write({ stateDir: join(dir, 'a'), limits: { promptMaxChars: 2000 } })
    const config = watchConfig(file)
    expect(config.get().limits.promptMaxChars).toBe(2000)
    write({ stateDir: join(dir, 'b'), limits: { promptMaxChars: 3000 }, backend: 'sdk' })
    expect(config.get()).toMatchObject({ stateDir: join(dir, 'a'), backend: 'sdk', limits: { promptMaxChars: 3000 } })
  })
  it('keeps the last good configuration and reports an invalid edit once', () => {
    write({ stateDir: join(dir, 'a'), port: 5000 })
    const errors: Error[] = []
    const config = watchConfig(file, error => errors.push(error))
    write({ stateDir: join(dir, 'a'), port: 'nope' })
    expect(config.get().port).toBe(5000)
    expect(config.get().port).toBe(5000)
    expect(errors).toHaveLength(1)
    write({ stateDir: join(dir, 'a'), port: 5001 })
    expect(config.get().port).toBe(5001)
  })
})
