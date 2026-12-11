/** Tests for scripts/superagent with a fake `launchctl` on PATH and a fake health server; HOME is a temporary directory. */
import { execFile } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'

const script = join(import.meta.dirname, '..', 'scripts', 'superagent')
const label = 'kr.ingstory.claude-superagent'
let home: string
let server: Server | undefined
let health: Record<string, unknown> = {}
let setup: unknown = null

/**
 * Fake launchctl: logs its arguments; `print` answers from `print.txt` and fails (113, as launchctl does) when that file is absent.
 * `bootstrap` loads the job from `bootstrap.txt`, as launchd does, and a `print` that answered moves on to `next.txt`, as a job
 * whose process starts a moment later; so the job's state follows the script's own calls rather than a timer of the spec.
 */
function fakeLaunchctl() {
  mkdirSync(join(home, 'bin'))
  const file = join(home, 'bin', 'launchctl')
  writeFileSync(file, `#!/bin/sh
echo "$*" >> '${home}/launchctl.log'
if [ "$1" = bootstrap ] && [ -f '${home}/bootstrap.txt' ]; then mv '${home}/bootstrap.txt' '${home}/print.txt'; fi
if [ "$1" = print ]; then
  [ -f '${home}/print.txt' ] || exit 113
  cat '${home}/print.txt'
  if [ -f '${home}/next.txt' ]; then mv '${home}/next.txt' '${home}/print.txt'; fi
  exit 0
fi
exit 0
`)
  chmodSync(file, 0o755)
}
/** What `launchctl print` says of the loaded job, with its process id once it runs. */
const job = (pid?: number) => `${label} = {\n\tstate = running\n${pid ? `\tpid = ${pid}\n` : ''}}\n`
const loaded = (pid?: number) => writeFileSync(join(home, 'print.txt'), job(pid))
const calls = () => existsSync(join(home, 'launchctl.log')) ? readFileSync(join(home, 'launchctl.log'), 'utf8').trim().split('\n') : []

async function serve(): Promise<number> {
  server = createServer((req, res) => {
    expect(req.headers['x-orchestrator-request']).toBe('1')
    res.setHeader('content-type', 'application/json')
    if (req.url === '/orchestrator/api/health') res.end(JSON.stringify(health))
    else if (req.url === '/orchestrator/api/state') res.end(JSON.stringify({ setup: { problem: setup }, health }))
    else { res.statusCode = 404; res.end('{}') }
  })
  await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve))
  return (server.address() as AddressInfo).port
}

/**
 * Run the script against the fake server's port; returns the exit code and output. No spec waits out `--start-timeout`: the job's
 * state follows the script's own launchctl calls, so it only bounds a run that would fail anyway.
 */
function run(port: number, ...args: string[]): Promise<{ code: number; out: string }> {
  writeFileSync(join(home, 'config.json'), JSON.stringify({ port }))
  return new Promise(resolve => {
    execFile(script, [...args, '--config', join(home, 'config.json'), '--start-timeout', '10'],
      { env: { ...process.env, HOME: home, PATH: `${join(home, 'bin')}:${process.env.PATH}` } },
      (error, stdout, stderr) => resolve({ code: error ? (error as { code?: number }).code ?? 1 : 0, out: stdout + stderr }))
  })
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'superagent-script-'))
  fakeLaunchctl()
  health = { runtime: { state: 'ready' }, github: { state: 'ready' } }
  setup = null
})
afterEach(() => { server?.close(); server = undefined; rmSync(home, { recursive: true, force: true }) })

it('exits 0 when the job runs and every component is healthy', async () => {
  loaded(4242)
  expect((await run(await serve(), 'status')).code).toBe(0)
})

it('exits 1 when the job is not loaded, has no process, or does not answer', async () => {
  const port = await serve()
  expect((await run(port, 'status')).code).toBe(1)
  loaded()
  expect((await run(port, 'status')).code).toBe(1)
  loaded(4242)
  server!.close(); server = undefined
  expect((await run(port, 'status')).code).toBe(1)
})

it('exits 1 when the runtime reports an error', async () => {
  loaded(4242)
  health = { runtime: { state: 'error', detail: 'database locked' } }
  expect((await run(await serve(), 'status')).code).toBe(1)
})

it('exits 2 when a component other than the runtime reports an error', async () => {
  loaded(4242)
  health = { runtime: { state: 'ready' }, github: { state: 'error', detail: 'poll failed' } }
  const { code, out } = await run(await serve(), 'status')
  expect(code).toBe(2)
  expect(out).toContain('poll failed')
})

it('exits 3 when the service runs and waits for setup', async () => {
  loaded(4242)
  setup = { place: 'github', code: 'cli-missing', values: {}, detail: 'The agent GitHub CLI is not set.' }
  expect((await run(await serve(), 'status')).code).toBe(3)
})

it('start bootstraps an unloaded job from the LaunchAgents plist, then reports its state', async () => {
  const port = await serve()
  expect((await run(port, 'start')).code).toBe(1)
  expect(calls().some(call => call.startsWith('bootstrap'))).toBe(false)
  mkdirSync(join(home, 'Library', 'LaunchAgents'), { recursive: true })
  writeFileSync(join(home, 'Library', 'LaunchAgents', `${label}.plist`), '<plist/>')
  // The bootstrap loads the job, whose process the next look finds running: the start waits for it.
  writeFileSync(join(home, 'bootstrap.txt'), job())
  writeFileSync(join(home, 'next.txt'), job(4242))
  expect((await run(port, 'start')).code).toBe(0)
  expect(calls().filter(call => call.startsWith('print')).length).toBeGreaterThanOrEqual(3)
  expect(calls().some(call => call === `bootstrap gui/${process.getuid!()} ${join(home, 'Library', 'LaunchAgents', `${label}.plist`)}`)).toBe(true)
})

it('stop boots the job out; restart kickstarts it with -k', async () => {
  loaded(4242)
  const port = await serve()
  expect((await run(port, 'stop')).code).toBe(0)
  expect(calls()).toContain(`bootout gui/${process.getuid!()}/${label}`)
  expect((await run(port, 'restart')).code).toBe(0)
  expect(calls()).toContain(`kickstart -k gui/${process.getuid!()}/${label}`)
})
