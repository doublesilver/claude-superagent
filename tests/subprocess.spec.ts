import { afterEach, describe, expect, it, vi } from 'vitest'
import { LocalSubprocess, SENSITIVE_ENV_PATTERN, scrubbedParentEnv, type SpawnSpec } from '../src/infra/subprocess.ts'

const STDIO = { stdin: 'ignore', stdout: { maxBytes: 1 << 20 }, stderr: { maxBytes: 1 << 20 } } as const
const runner = new LocalSubprocess()
const run = async (spec: Partial<SpawnSpec> & { argv: string[] }) => {
  const handle = runner.spawn({ cwd: '/', graceMs: 200, stdio: STDIO, ...spec })
  const outcome = await handle.done
  return { outcome, out: handle.collected.stdout!.readFrom(0), err: handle.collected.stderr!.readFrom(0) }
}
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true } catch { return false } }
afterEach(() => { vi.unstubAllEnvs() })

describe('credential-shaped environment', () => {
  it('matches the names the earlier host stripped', () => {
    for (const name of ['GH_TOKEN', 'ANTHROPIC_API_KEY', 'aws_secret_access_key', 'DB_PASSWORD', 'SSH_AUTH_KEY']) expect(SENSITIVE_ENV_PATTERN.test(name), name).toBe(true)
    for (const name of ['PATH', 'HOME', 'GIT_ASKPASS', 'LANG']) expect(SENSITIVE_ENV_PATTERN.test(name), name).toBe(false)
  })
  it('is stripped from what the child sees, along with SUPERAGENT_*, while ordinary names and explicit entries survive', async () => {
    vi.stubEnv('GH_TOKEN', 'ambient-token'); vi.stubEnv('ANTHROPIC_API_KEY', 'ambient-key'); vi.stubEnv('db_password', 'ambient-pw')
    vi.stubEnv('SUPERAGENT_CONFIG', '/x'); vi.stubEnv('KEEP_ME', 'kept')
    expect(scrubbedParentEnv()).not.toHaveProperty('GH_TOKEN')
    const { out } = await run({ argv: ['/usr/bin/env'], env: { EXPLICIT_TOKEN: 'test-given' } })
    const names = new Map(out.text.split('\n').map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]))
    expect(names.get('KEEP_ME')).toBe('kept')
    expect(names.get('EXPLICIT_TOKEN')).toBe('test-given')
    for (const name of ['GH_TOKEN', 'ANTHROPIC_API_KEY', 'db_password', 'SUPERAGENT_CONFIG']) expect(names.has(name), name).toBe(false)
    expect(out.text).not.toContain('ambient')
  })
})

describe('running a command', () => {
  it('collects output and the exit code', async () => {
    const { outcome, out, err } = await run({ argv: ['sh', '-c', 'echo out; echo err >&2; exit 3'] })
    expect(outcome).toEqual({ exitCode: 3, signal: null, timedOut: false })
    expect([out.text, err.text]).toEqual(['out\n', 'err\n'])
  })
  it('caps output at maxBytes and says it lost the rest', async () => {
    const { out, err } = await run({ argv: ['sh', '-c', 'head -c 5000 /dev/zero | tr "\\0" a'], stdio: { stdin: 'ignore', stdout: { maxBytes: 100 }, stderr: { maxBytes: 100 } } })
    expect(out.text).toHaveLength(100)
    expect(out.lossy).toBe(true)
    expect(err.lossy).toBe(false)
  })
  it('rejects when the program cannot be started', async () => {
    await expect(runner.spawn({ argv: ['/nonexistent/program'], cwd: '/', graceMs: 200, stdio: STDIO }).done).rejects.toMatchObject({ code: 'ENOENT' })
  })
  it('does not start a child that is already aborted', () => {
    expect(() => runner.spawn({ argv: ['sh', '-c', 'touch /tmp/should-not-exist-superagent'], cwd: '/', graceMs: 200, stdio: STDIO, signal: AbortSignal.abort() })).toThrow()
  })
})

describe('ending a child', () => {
  it('kills it, and the shell\'s descendants, when the time limit passes', async () => {
    const started = Date.now()
    const handle = runner.spawn({ argv: ['sh', '-c', 'sleep 30 & echo $!; wait'], cwd: '/', stdio: STDIO, timeoutMs: 300, graceMs: 200 })
    const outcome = await handle.done
    expect(outcome).toMatchObject({ exitCode: null, timedOut: true })
    expect(Date.now() - started).toBeLessThan(10_000)
    const grandchild = Number(handle.collected.stdout!.readFrom(0).text.trim())
    expect(grandchild).toBeGreaterThan(0)
    await vi.waitFor(() => { expect(alive(grandchild)).toBe(false) }, { timeout: 5000 })
  })
  it('kills it when the signal aborts, escalating to SIGKILL for a child that ignores SIGTERM', async () => {
    const controller = new AbortController()
    const handle = runner.spawn({ argv: ['sh', '-c', 'trap "" TERM; echo ready; while :; do sleep 1; done'], cwd: '/', stdio: STDIO, signal: controller.signal, graceMs: 300 })
    await vi.waitFor(() => { expect(handle.collected.stdout!.readFrom(0).text).toContain('ready') })
    controller.abort()
    const outcome = await handle.done
    expect(outcome).toEqual({ exitCode: null, signal: 'SIGKILL', timedOut: false })
  })
  it('leaves a child that finishes in time alone', async () => {
    const { outcome } = await run({ argv: ['true'], timeoutMs: 5000 })
    expect(outcome).toEqual({ exitCode: 0, signal: null, timedOut: false })
  })
})
