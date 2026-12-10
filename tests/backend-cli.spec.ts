/** CliBackend against fake-claude (a replaying stand-in for `claude -p`), the stream-json translator on recorded frames, and the Bash hook. */
import { spawn, spawnSync } from 'node:child_process'
import { getEventListeners } from 'node:events'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CliBackend, TRANSCRIPT_MEMORY, type CliBackendOptions } from '../src/backend/cli.ts'
import { classify } from '../src/backend/errors.ts'
import type { TurnScript } from '../src/backend/fake.ts'
import { decideBash, hookOutput, parseHookArgs } from '../src/backend/hook-bash.ts'
import { messageUuid, sessionUuid } from '../src/backend/ids.ts'
import { NO_WAIT_MAX_TIMEOUT_MS, ROUTER_PROFILE, WORKER_PROFILE, cacheEnv, preparePrivateDir, sessionCacheDir, sessionTmpDir } from '../src/backend/profiles.ts'
import { parseFrame, StreamTranslator, type Frame, type Signal } from '../src/backend/stream-json.ts'
import type { BackendEvent, OutboundMessage } from '../src/backend/types.ts'
import { deferred, sleep, waitUntil } from './fixtures/async.ts'
import { describeBackendContract, specFor, type BackendHarness } from './fixtures/backend-contract.ts'

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url))
const FAKE = here('./fixtures/fake-claude.mjs')
const SECRET_PATH = '/secrets/superagent/secrets.env'
const dirs: string[] = []

/** A CliBackend whose child is fake-claude; `script` writes the turn scripts the fake reads from the run directory. */
function harnessFor(options: { spawnError?: boolean } & Pick<CliBackendOptions, 'idleTtlMs' | 'schedule'> = {}): BackendHarness & { dir: string; run: string; backend: CliBackend } {
  const dir = mkdtempSync(join(tmpdir(), 'cli-backend-'))
  dirs.push(dir)
  const work = join(dir, 'work'), run = join(dir, 'state', 'run')
  mkdirSync(work)
  mkdirSync(run, { recursive: true })
  // Exit code 127 stands for "the executable does not exist": the backend learns it from the child's `error` event, as with a real ENOENT.
  const fakeSpawn = ((command: string, args: string[], spawnOptions: { env?: Record<string, string> }) => {
    // The session's temporary root lies outside `dir` (`sessionTmpDir`), so it goes with it after the test.
    if (spawnOptions.env?.CLAUDE_CODE_TMPDIR) dirs.push(spawnOptions.env.CLAUDE_CODE_TMPDIR)
    const child = spawn(command, args, { ...spawnOptions, cwd: work })
    if (options.spawnError !== false) child.once('exit', code => { if (code === 127) child.emit('error', Object.assign(new Error('spawn claude ENOENT'), { code: 'ENOENT' })) })
    return child
  }) as typeof spawn
  const backend = new CliBackend({ stateDir: join(dir, 'state'), command: [process.execPath, FAKE], claudeConfigDir: join(dir, 'config'), spawn: fakeSpawn,
    hookCommand: ['/opt/hook dir/node', 'hook-bash.js'], secretPaths: [SECRET_PATH],
    ...options.idleTtlMs === undefined ? {} : { idleTtlMs: options.idleTtlMs }, ...options.schedule ? { schedule: options.schedule } : {} })
  let gates = 0
  const scriptFile = (key: string) => join(run, `${key}.script.json`)
  return { dir, run, backend,
    script(key, turns: TurnScript[]) {
      const written = turns.map(turn => {
        const { gate, exit, tasks, retries, text } = turn
        let gateName: string | undefined
        if (gate) {
          gateName = `g${++gates}`
          void gate.then(() => { writeFileSync(join(run, `${key}.gate.${gateName}`), '') })
        }
        return { ...gateName ? { gate: gateName } : {}, ...exit ? { exit: { code: exit.spawnError ? 127 : exit.code ?? 1 } } : {}, tasks, retries, text }
      })
      const before = existsSync(scriptFile(key)) ? JSON.parse(readFileSync(scriptFile(key), 'utf8')) as unknown[] : []
      writeFileSync(scriptFile(key), JSON.stringify([...before, ...written]))
    },
    async finishTask(key, taskId) {
      writeFileSync(join(run, `${key}.finish.${taskId}`), '')
      await waitUntil(() => !backend.get(key)?.runningTasks().some(task => task.id === taskId))
    },
    cleanup: async () => { await backend.dispose(0) } }
}
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

describeBackendContract('CliBackend + fake-claude', harnessFor)

const KEY = 'worker-t1'
const text = (id: string): OutboundMessage => ({ uuid: messageUuid(KEY, id), text: `text ${id}`, delivery: 'queue' })
const invocation = (run: string, key = KEY) => JSON.parse(readFileSync(join(run, `${key}.invocation.json`), 'utf8')) as { argv: string[]; env: Record<string, string> }
const json = (path: string) => JSON.parse(readFileSync(path, 'utf8')) as Record<string, any>
const valueAfter = (argv: string[], flag: string) => argv[argv.indexOf(flag) + 1]
/** Runs one scripted turn on a fresh session and returns what the backend reported. */
async function turn(h: ReturnType<typeof harnessFor>, script: Record<string, unknown>, key = KEY) {
  const events: BackendEvent[] = []
  h.backend.on(event => { events.push(event) })
  writeFileSync(join(h.run, `${key}.script.json`), JSON.stringify([script]))
  const handle = await h.backend.open(specFor(key), [], new AbortController().signal)
  await handle.send(text('a'))
  return { handle, events, idle: handle.whenIdle() }
}

describe('CliBackend process setup', () => {
  it('starts claude with the W0 isolation flags, the prompt file and a session id, and resumes it later', async () => {
    const h = harnessFor()
    const handle = await h.backend.open({ ...specFor(), effort: 'high' }, [], new AbortController().signal)
    const first = invocation(h.run).argv
    expect(first.slice(0, 6)).toEqual(['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'])
    expect(valueAfter(first, '--session-id')).toBe(sessionUuid(KEY))
    expect(first).not.toContain('--resume')
    expect([valueAfter(first, '--model'), valueAfter(first, '--effort'), valueAfter(first, '--permission-mode'), valueAfter(first, '--permission-prompts')]).toEqual(['sonnet', 'high', 'dontAsk', 'none'])
    expect(first).toContain('--strict-mcp-config')
    expect(valueAfter(first, '--setting-sources')).toBe('')
    expect(valueAfter(first, '--tools')).toBe(WORKER_PROFILE.builtinTools.join(','))
    expect(valueAfter(first, '--allowedTools')).toBe(WORKER_PROFILE.allowedTools.join(','))
    expect(valueAfter(first, '--system-prompt-snapshot')).toBe('off')
    expect(readFileSync(valueAfter(first, '--append-system-prompt-file')!, 'utf8')).toBe('p')
    expect(first).not.toContain('--add-dir')
    expect(first).not.toContain('--plugin-dir')
    await handle.send(text('a'))
    await handle.whenIdle()
    await handle.close({ graceMs: 0 })
    await h.backend.open(specFor(), [], new AbortController().signal)
    const second = invocation(h.run).argv
    expect(valueAfter(second, '--resume')).toBe(sessionUuid(KEY))
    expect(second).not.toContain('--session-id')
    await h.cleanup()
  })
  it('loads skills as a plugin that links to <skillsDir>/.claude/skills, because --add-dir skills need the project setting source (W0 #7)', async () => {
    const h = harnessFor()
    const skills = join(h.dir, 'skills')
    mkdirSync(join(skills, '.claude', 'skills', 'probe'), { recursive: true })
    writeFileSync(join(skills, '.claude', 'skills', 'probe', 'SKILL.md'), '---\nname: probe\ndescription: d\n---\nbody')
    await h.backend.open({ ...specFor(), skillsDir: skills }, [], new AbortController().signal)
    const { argv } = invocation(h.run)
    const plugin = valueAfter(argv, '--plugin-dir')!
    expect(argv).not.toContain('--add-dir')
    expect(json(join(plugin, '.claude-plugin', 'plugin.json'))).toMatchObject({ name: 'sa' })
    expect(readFileSync(join(plugin, 'skills', 'probe', 'SKILL.md'), 'utf8')).toContain('body')
    expect(plugin.startsWith(join(h.dir, 'state', 'plugins'))).toBe(true)
    await h.cleanup()
  })
  it('writes private settings: the hook, sandbox denyRead, Read deny rules and no unsandboxed commands', async () => {
    const h = harnessFor()
    await h.backend.open(specFor(), [], new AbortController().signal)
    const settingsPath = valueAfter(invocation(h.run).argv, '--settings')!
    expect(statSync(settingsPath).mode & 0o777).toBe(0o600)
    const settings = json(settingsPath)
    expect(settings.sandbox).toMatchObject({ enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false })
    expect(settings.sandbox.filesystem.denyRead).toEqual(expect.arrayContaining([SECRET_PATH, h.run]))
    expect(settings.permissions.deny).toEqual(expect.arrayContaining([`Read(/${SECRET_PATH})`, `Read(/${SECRET_PATH}/**)`, `Read(/${h.run})`, `Read(/${h.run}/**)`]))
    // The file tools write only in the session's directory; this one works outside the state directory, which is closed to writes (C1, H1).
    expect(settings.permissions.blockWritesOutsideWorkingDirectories).toBe(true)
    expect(settings.sandbox.filesystem.denyWrite).toContain(join(h.dir, 'state'))
    expect(settings.sandbox.network.allowedDomains).toContain('github.com')
    // NEW-2: the package manager caches the env points at are the only writable place outside the working directory and temp.
    expect(settings.sandbox.filesystem.allowWrite).toEqual([sessionCacheDir(specFor().key)])
    expect(statSync(sessionCacheDir(specFor().key)).isDirectory()).toBe(true)
    // R3-5: the sandbox gives the session's commands <CLAUDE_CODE_TMPDIR>/claude-<uid> as $TMPDIR instead of the shared /tmp/claude-<uid>.
    const tmp = sessionTmpDir(specFor().key, join(h.dir, 'state'))
    expect(invocation(h.run).env).toMatchObject({ CLAUDE_CODE_TMPDIR: tmp })
    expect(statSync(tmp).mode & 0o777).toBe(0o700)
    // E2E: the agent's account authors commits and PRs, so Claude Code adds no attribution by default.
    expect(settings.attribution).toBe(false)
    const hook = settings.hooks.PreToolUse[0]
    expect(hook.matcher).toBe('Bash')
    expect(hook.hooks[0].command).toBe("'/opt/hook dir/node' hook-bash.js --cap-ms 5000")
    await h.cleanup()
  })
  it('gives the router the no-wait hook and no background tasks, and a worker neither', async () => {
    const h = harnessFor()
    const router = { ...specFor('orchestrator-x'), role: 'orchestrator' as const, systemPrompt: { mode: 'replace' as const, text: 'r', revision: 1 } }
    await h.backend.open(router, [], new AbortController().signal)
    await h.backend.open(specFor(), [], new AbortController().signal)
    const routerRun = invocation(h.run, 'orchestrator-x'), workerRun = invocation(h.run)
    expect(routerRun.env).toMatchObject({ CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1', BASH_DEFAULT_TIMEOUT_MS: '5000' })
    expect(routerRun.argv).toContain('--system-prompt-file')
    expect(json(valueAfter(routerRun.argv, '--settings')!).hooks.PreToolUse[0].hooks[0].command).toContain(`--no-wait --no-wait-max-ms ${NO_WAIT_MAX_TIMEOUT_MS}`)
    expect(workerRun.env).not.toHaveProperty('CLAUDE_CODE_DISABLE_BACKGROUND_TASKS')
    await h.cleanup()
  })
  it('points --mcp-config at a private file with a loopback URL and a random token, different per session', async () => {
    const h = harnessFor()
    await h.backend.open(specFor('worker-a'), [], new AbortController().signal)
    await h.backend.open(specFor('worker-b'), [], new AbortController().signal)
    const files = ['worker-a', 'worker-b'].map(key => valueAfter(invocation(h.run, key).argv, '--mcp-config')!)
    expect(statSync(files[0]!).mode & 0o777).toBe(0o600)
    const urls = files.map(file => json(file).mcpServers.sa as { type: string; url: string; alwaysLoad: boolean })
    for (const server of urls) expect(server).toMatchObject({ type: 'http', alwaysLoad: true, url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/mcp\/[0-9a-f]{32}$/) })
    expect(urls[0]!.url).not.toBe(urls[1]!.url)
    await h.cleanup()
  })
  it('passes exactly the spec env plus the profile env, and refuses a spec that carries a key or token', async () => {
    const h = harnessFor()
    const previous = process.env.ANTHROPIC_API_KEY
    process.env.ANTHROPIC_API_KEY = 'test-not-for-the-child'
    try {
      await h.backend.open({ ...specFor(), env: { PATH: '/usr/bin', HOME: '/h' } }, [], new AbortController().signal)
      const env = invocation(h.run).env
      // The configured Claude config directory goes along, so the child writes its transcripts where the backend reads them.
      expect(env).toMatchObject({ PATH: '/usr/bin', HOME: '/h', BASH_DEFAULT_TIMEOUT_MS: '5000', CLAUDE_CONFIG_DIR: join(h.dir, 'config') })
      // the OS may add a few of its own (macOS adds __CF_USER_TEXT_ENCODING); nothing of this test process's environment may be in there
      expect(env).toMatchObject({ npm_config_cache: join(sessionCacheDir(specFor().key), 'npm') })
      expect(Object.keys(env).filter(name => !name.startsWith('__') && !['PATH', 'HOME', 'BASH_DEFAULT_TIMEOUT_MS', 'PWD', 'CLAUDE_CONFIG_DIR',
        'CLAUDE_CODE_TMPDIR', ...Object.keys(cacheEnv(sessionCacheDir(specFor().key)))].includes(name))).toEqual([])
    } finally { if (previous === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = previous }
    for (const name of ['ANTHROPIC_API_KEY', 'GH_TOKEN', 'GITHUB_TOKEN']) {
      await expect(h.backend.open({ ...specFor(`worker-${name}`), env: { [name]: 'x' } }, [], new AbortController().signal)).rejects.toThrow(name)
      expect(h.backend.get(`worker-${name}`)).toBeUndefined()
    }
    await h.cleanup()
  })
  it('lists the models the CLI reported', async () => {
    const h = harnessFor()
    await h.backend.open(specFor(), [], new AbortController().signal)
    expect(await h.backend.models()).toEqual([{ id: 'opus', label: 'Opus' }, { id: 'sonnet', label: 'Sonnet' }])
    await h.cleanup()
  })
})

describe('CliBackend failure signals', () => {
  it('closes a session whose init reports an apiKeySource other than none', async () => {
    const h = harnessFor()
    const { handle, events, idle } = await turn(h, { apiKeySource: 'ANTHROPIC_API_KEY', text: 'x' })
    await expect(idle).rejects.toThrow()
    expect(events.at(-1)).toMatchObject({ type: 'exited', error: { class: 'permanent', code: 'api_key_source' } })
    expect(handle.status()).toBe('closed')
    await h.cleanup()
  })
  it('holds budget on a rejected rate_limit_event and closes the session', async () => {
    const h = harnessFor()
    const { events, idle } = await turn(h, { rateLimit: 'rejected', text: 'x' })
    await expect(idle).rejects.toThrow()
    expect(events.at(-1)).toMatchObject({ type: 'exited', error: { class: 'budget-hold', code: 'usage_limit', message: expect.stringContaining('until 2026-12-14'),
      resetsAt: expect.stringMatching(/^2026-12-14T/) } })
    await h.cleanup()
  })
  it('reports the assistant error of a failed result and does not retry an interrupted turn', async () => {
    const h = harnessFor()
    const failed = await turn(h, { text: 'oops', isError: true, assistantError: 'overloaded' })
    await failed.idle
    const ended = failed.events.find(event => event.type === 'turn-ended')
    expect(ended).toMatchObject({ result: { isError: true, errors: ['overloaded', 'stopped'] } })
    expect(classify({ kind: 'result', subtype: 'success', isError: true, assistantError: 'overloaded' })?.class).toBe('transient')
    expect(classify({ kind: 'result', subtype: 'error_during_execution', isError: true, hostInterrupted: true })?.class).toBe('permanent')
    await h.cleanup()
  })
  it('rejects a start the process never answers, with the process error', async () => {
    const h = harnessFor()
    const backend = new CliBackend({ stateDir: join(h.dir, 'state'), command: ['/bin/sh', '-c', 'exit 3', 'claude'], claudeConfigDir: join(h.dir, 'config') })
    dirs.push(sessionTmpDir('worker-x', join(h.dir, 'state')))
    await expect(backend.open({ ...specFor('worker-x'), cwd: h.dir }, [], new AbortController().signal)).rejects.toThrow('code 3')
    expect(backend.get('worker-x')).toBeUndefined()
    await backend.dispose(0)
  })
  it('goes idle again when the CLI drops a message whose uuid it already has', async () => {
    const h = harnessFor()
    h.script(KEY, [{ text: 'once' }])
    const handle = await h.backend.open(specFor(), [], new AbortController().signal)
    const events: BackendEvent[] = []
    h.backend.on(event => { events.push(event) })
    await handle.send(text('a'))
    await handle.whenIdle()
    await handle.send(text('a'))
    await handle.whenIdle()
    expect(handle.status()).toBe('idle')
    expect(events.filter(event => event.type === 'turn-ended')).toHaveLength(1)
    await h.cleanup()
  })
  it('stops one task without ending the session', async () => {
    const h = harnessFor()
    h.script(KEY, [{ tasks: [{ id: 'bg', afterTurn: true }, { id: 'other', afterTurn: true }] }])
    const handle = await h.backend.open(specFor(), [], new AbortController().signal)
    await handle.send(text('a'))
    await handle.whenIdle()
    expect(await handle.stopTask('bg')).toBe(true)
    expect(handle.runningTasks().map(task => task.id)).toEqual(['other'])
    expect(handle.status()).toBe('idle')
    await sleep(20)
    expect(await handle.stopTask('bg')).toBe(false)
    await h.cleanup()
  })
})

describe('CliBackend session lifetime', () => {
  it('ties the signal to the start only: aborting it later neither cuts a running turn nor keeps a listener', async () => {
    const h = harnessFor()
    const gate = deferred()
    h.script(KEY, [{ gate: gate.promise, text: 'done' }])
    const start = new AbortController()
    const handle = await h.backend.open(specFor(), [], start.signal)
    expect(getEventListeners(start.signal, 'abort')).toHaveLength(0)
    await handle.send(text('a'))
    start.abort()
    await sleep(50)
    expect(handle.status()).toBe('running')
    gate.resolve()
    await handle.whenIdle()
    expect(handle.lastAssistantText()).toBe('done')
    await h.cleanup()
  })
  it('does not pile up abort listeners on a shared signal across reopens', async () => {
    const h = harnessFor()
    const lifetime = new AbortController()
    for (let round = 0; round < 5; round++) {
      const handle = await h.backend.open(specFor(), [], lifetime.signal)
      await handle.close({ graceMs: 0 })
    }
    expect(getEventListeners(lifetime.signal, 'abort')).toHaveLength(0)
    await h.cleanup()
  })
  it('still closes a session whose signal aborts while it starts', async () => {
    const h = harnessFor()
    const start = new AbortController()
    const opening = h.backend.open(specFor(), [], start.signal)
    await waitUntil(() => h.backend.get(KEY) !== undefined)
    start.abort()
    await expect(opening).rejects.toThrow()
    expect(h.backend.get(KEY)).toBeUndefined()
    await h.cleanup()
  })
  it('resolves a whenIdle asked while the process starts, once it answered', async () => {
    const h = harnessFor()
    const opening = h.backend.open(specFor(), [], new AbortController().signal)
    await waitUntil(() => h.backend.get(KEY) !== undefined)
    const starting = h.backend.get(KEY)!
    expect(starting.status()).toBe('starting')
    const idle = starting.whenIdle().then(() => 'idle')
    await opening
    expect(await Promise.race([idle, sleep(1000).then(() => 'hung')])).toBe('idle')
    await h.cleanup()
  })
  it('keeps a bounded transcript in memory, the newest entries last', async () => {
    const h = harnessFor()
    const id = sessionUuid('worker-long')
    for (let index = 0; index < TRANSCRIPT_MEMORY + 50; index++) h.backend.record(id, { role: 'user', text: `m${index}` })
    const entries = await h.backend.transcript(id, 0, 10 * TRANSCRIPT_MEMORY)
    expect(entries).toHaveLength(TRANSCRIPT_MEMORY)
    expect(entries[0]!.text).toBe('m50')
    expect(entries.at(-1)!.text).toBe(`m${TRANSCRIPT_MEMORY + 49}`)
    await h.cleanup()
  })
  it('reports a stopped task once even when the CLI answers the stop before it announces the end', async () => {
    const h = harnessFor()
    h.script(KEY, [{ tasks: [{ id: 'bg', afterTurn: true }] }])
    const handle = await h.backend.open({ ...specFor(), env: { FAKE_STOP_ANSWER_FIRST: '1' } }, [], new AbortController().signal)
    await handle.send(text('a'))
    await handle.whenIdle()
    const events: BackendEvent[] = []
    h.backend.on(event => { events.push(event) })
    expect(await handle.stopTask('bg')).toBe(true)
    await waitUntil(() => readFileSync(join(h.run, `${KEY}.trace.log`), 'utf8').includes('"task_notification"'))
    await sleep(30)
    expect(events.filter(event => event.type === 'task' && event.taskId === 'bg')).toEqual([expect.objectContaining({ status: 'stopped' })])
    await h.cleanup()
  })
  it('gives keys that sanitise to the same name their own run files', async () => {
    const h = harnessFor()
    await h.backend.open({ ...specFor('worker-a_b'), systemPrompt: { mode: 'append', text: 'one', revision: 1 } }, [], new AbortController().signal)
    await h.backend.open({ ...specFor('worker-a/b'), systemPrompt: { mode: 'append', text: 'two', revision: 1 } }, [], new AbortController().signal)
    const prompts = readdirSync(h.run).filter(name => name.endsWith('.prompt.md')).map(name => readFileSync(join(h.run, name), 'utf8')).sort()
    expect(prompts).toEqual(['one', 'two'])
    await h.cleanup()
  })
})

/** A fake clock for the idle timer: `schedule` records each timer, `fire` runs the ones still armed. */
function fakeClock() {
  const timers = new Set<{ run: () => void; ms: number }>()
  const schedule: NonNullable<CliBackendOptions['schedule']> = (run, ms) => {
    const timer = { run, ms }
    timers.add(timer)
    return () => { timers.delete(timer) }
  }
  return { schedule, armed: () => [...timers], fire() { for (const timer of [...timers]) { timers.delete(timer); timer.run() } } }
}

describe('CliBackend idle TTL', () => {
  it('closes an idle worker after the default 2 minutes and resumes it on the next open', async () => {
    const clock = fakeClock()
    const h = harnessFor({ schedule: clock.schedule })
    const events: BackendEvent[] = []
    h.backend.on(event => { events.push(event) })
    const handle = await h.backend.open(specFor(), [], new AbortController().signal)
    expect(clock.armed().map(timer => timer.ms)).toEqual([120_000])
    await handle.send(text('a'))
    // A running turn holds the process: no timer counts down meanwhile.
    expect(clock.armed()).toEqual([])
    await handle.whenIdle()
    expect(clock.armed().map(timer => timer.ms)).toEqual([120_000])
    clock.fire()
    await waitUntil(() => handle.status() === 'closed' && h.backend.get(KEY) === undefined)
    expect(events.at(-1)).toMatchObject({ type: 'exited', key: KEY })
    expect(events.at(-1)).not.toHaveProperty('error')
    await h.backend.open(specFor(), [], new AbortController().signal)
    expect(valueAfter(invocation(h.run).argv, '--resume')).toBe(sessionUuid(KEY))
    await h.cleanup()
  })
  it('keeps the session\'s cache and temporary directories on an idle close, and removes them when the session is discarded (R3-3)', async () => {
    const clock = fakeClock()
    const h = harnessFor({ schedule: clock.schedule })
    const cache = sessionCacheDir(KEY), tmp = sessionTmpDir(KEY, join(h.dir, 'state'))
    const handle = await h.backend.open(specFor(), [], new AbortController().signal)
    writeFileSync(join(cache, 'kept'), '')
    clock.fire()
    await waitUntil(() => handle.status() === 'closed' && h.backend.get(KEY) === undefined)
    expect(existsSync(join(cache, 'kept'))).toBe(true)
    expect(existsSync(tmp)).toBe(true)
    const again = await h.backend.open(specFor(), [], new AbortController().signal)
    // An open session keeps them; once its process is gone, a discard removes them.
    await h.backend.discard(KEY)
    expect(existsSync(join(cache, 'kept'))).toBe(true)
    await again.close({ graceMs: 0 })
    await h.backend.discard(KEY)
    expect(existsSync(cache)).toBe(false)
    expect(existsSync(tmp)).toBe(false)
    // A session opened after the discard gets its directories again.
    await h.backend.open(specFor(), [], new AbortController().signal)
    expect(existsSync(cache) && existsSync(tmp)).toBe(true)
    await h.cleanup()
  })
  it('never closes a worker that runs a background task, and counts down again once the task ends', async () => {
    const clock = fakeClock()
    const h = harnessFor({ schedule: clock.schedule, idleTtlMs: 5000 })
    h.script(KEY, [{ tasks: [{ id: 'bg', afterTurn: true }] }])
    const handle = await h.backend.open(specFor(), [], new AbortController().signal)
    await handle.send(text('a'))
    await handle.whenIdle()
    expect(handle.runningTasks()).toHaveLength(1)
    expect(clock.armed()).toEqual([])
    await h.finishTask(KEY, 'bg')
    await waitUntil(() => clock.armed().length === 1)
    expect(clock.armed()[0]!.ms).toBe(5000)
    await h.cleanup()
  })
  it('re-checks at expiry: a turn that started after the timer was armed keeps the process', async () => {
    const clock = fakeClock()
    const h = harnessFor({ schedule: clock.schedule })
    const gate = deferred()
    h.script(KEY, [{ gate: gate.promise }])
    const handle = await h.backend.open(specFor(), [], new AbortController().signal)
    const [stale] = clock.armed()
    await handle.send(text('a'))
    stale!.run()
    await sleep(30)
    expect(handle.status()).toBe('running')
    gate.resolve()
    await handle.whenIdle()
    expect(handle.status()).toBe('idle')
    expect(clock.armed()).toHaveLength(1)
    await h.cleanup()
  })
  it('leaves the main Session and a backend with the TTL turned off alone', async () => {
    const clock = fakeClock()
    const h = harnessFor({ schedule: clock.schedule })
    await h.backend.open({ ...specFor('orchestrator-m'), role: 'orchestrator' }, [], new AbortController().signal)
    expect(clock.armed()).toEqual([])
    const off = harnessFor({ schedule: clock.schedule, idleTtlMs: 0 })
    await off.backend.open(specFor(), [], new AbortController().signal)
    expect(clock.armed()).toEqual([])
    await h.cleanup(); await off.cleanup()
  })
})

describe('StreamTranslator on recorded frames (tests/fixtures/claude-recordings)', () => {
  const frames = (name: string): Frame[] => readFileSync(here(`./fixtures/claude-recordings/${name}.jsonl`), 'utf8').split('\n').flatMap(line => { const frame = parseFrame(line); return frame ? [frame] : [] })
  const replay = (name: string, injected: string[] = []) => {
    const translator = new StreamTranslator('worker-t1', new Set(injected), () => new Date('2026-12-10T00:00:00Z'))
    return frames(name).flatMap(frame => translator.translate(frame))
  }
  const A = 'a058242f-e687-47f2-a252-19b31e6a796f', B = '0bbaba1f-94b2-4566-a0f1-476a3ec2f6a2', C = 'a0de94f5-d992-45be-952e-df0bedeb8e9d'
  const D = 'd57c4bfe-eb1c-4b2f-962a-fcedca62331b', E = 'a969eac4-45d5-4995-9e95-379413232cc6'

  it('makes one turn per real result: a steer joins the running turn, a queue starts the next, and the empty inject result is skipped', () => {
    const out = replay('input-fields', [D])
    expect(out.filter(signal => signal.type === 'turn-started')).toHaveLength(3)
    const ended = out.flatMap(signal => signal.type === 'turn-ended' ? [signal.result] : [])
    expect(ended.map(result => [result.consumed, result.text, result.numTurns])).toEqual([[[A, B], 'A-DONE BANANA', 2], [[C], 'CHERRY', 1], [[E], 'DELTA-42', 1]])
    expect(out.flatMap(signal => signal.type === 'consumed' ? signal.uuids : [])).toEqual(expect.arrayContaining([A, B, C, D, E]))
    // the inject's consumed event comes without its own turn
    const at = (predicate: (signal: Signal) => boolean) => out.findIndex(predicate)
    expect(at(signal => signal.type === 'consumed' && signal.uuids[0] === D)).toBeGreaterThan(at(signal => signal.type === 'turn-ended'))
    expect(out.filter(signal => signal.type === 'turn-ended')).toHaveLength(3)
  })
  it('measures a resumed process against the session total it continues from, and reports no cost when that is unknown', () => {
    const result = (total: number) => ({ type: 'result', subtype: 'success', is_error: false, num_turns: 1, result: 'x', total_cost_usd: total, user_message_uuids: [] })
    const cost = (baseline: number | null, total: number) => {
      const out = new StreamTranslator('k', new Set(), () => new Date(), baseline).translate(result(total))
      return out.flatMap(signal => signal.type === 'turn-ended' ? [signal.result.costUsd] : [])[0]
    }
    expect(cost(0, 0.004)).toBeCloseTo(0.004)
    expect(cost(0.004, 0.0063)).toBeCloseTo(0.0023)
    expect(cost(null, 0.0063)).toBe(0)
  })
  it('reports task starts and ends with their description and kind, and the cost as a per-turn delta', () => {
    const out = replay('input-fields', [D])
    const tasks = out.flatMap(signal => signal.type === 'task' ? [[signal.taskId, signal.status, signal.info?.kind]] : [])
    expect(tasks[0]).toEqual([expect.any(String), 'started', 'local_bash'])
    expect(tasks[1]![1]).toBe('completed')
    const costs = out.flatMap(signal => signal.type === 'turn-ended' ? [signal.result.costUsd] : [])
    expect(costs.every(cost => cost >= 0 && cost < 0.01)).toBe(true)
    expect(costs[0]).toBeCloseTo(0.00089362, 6)
    expect(costs[1]).toBeCloseTo(0.0009709 - 0.00089362, 6)
  })
  it('ends an interrupted turn with error_during_execution as an error, and sees the cancelled command settle', () => {
    const out = replay('interrupt')
    const ended = out.flatMap(signal => signal.type === 'turn-ended' ? [signal.result] : [])
    expect(ended[0]).toMatchObject({ subtype: 'error_during_execution', isError: true })
    expect(out.some(signal => signal.type === 'settled')).toBe(true)
    expect(out.find(signal => signal.type === 'control-response')).toMatchObject({ ok: true })
  })
  it('opens a turn from the init of a task wake-up that has no command', () => {
    const out = replay('bg-task')
    const kinds = out.map(signal => signal.type)
    // the recording holds a first turn, the wake-up after the background task ends, and a second session's turn
    expect(kinds.filter(kind => kind === 'turn-started')).toHaveLength(3)
    const ended = out.flatMap(signal => signal.type === 'turn-ended' ? [signal.result] : [])
    expect(ended[1]).toMatchObject({ text: 'BG-DONE', consumed: [] })
  })
  it('carries the assistant error and the API status of a failed result, which the host counts rate_limit retries by', () => {
    const translator = new StreamTranslator('k', new Set())
    translator.translate({ type: 'assistant', parent_tool_use_id: null, error: 'rate_limit', message: { content: [{ type: 'text', text: 'API Error: Rate limited' }] } })
    const out = translator.translate({ type: 'result', subtype: 'success', is_error: true, num_turns: 1, result: 'API Error: Rate limited', api_error_status: 429,
      total_cost_usd: 0, user_message_uuids: [] })
    const result = out.flatMap(signal => signal.type === 'turn-ended' ? [signal.result] : [])[0]
    expect(result).toMatchObject({ assistantError: 'rate_limit', status: 429, error: { class: 'transient', status: 429 } })
    const ok = new StreamTranslator('k', new Set()).translate({ type: 'result', subtype: 'success', is_error: false, num_turns: 1, result: 'x', api_error_status: null })
    expect(ok.flatMap(signal => signal.type === 'turn-ended' ? [signal.result] : [])[0]).not.toHaveProperty('assistantError')
  })
  it('turns api_retry and a rejected rate_limit_event into signals and ignores noise', () => {
    const translator = new StreamTranslator('k', new Set())
    expect(translator.translate({ type: 'system', subtype: 'api_retry', attempt: 2, max_retries: 3, retry_delay_ms: 500, error_status: 529, error: 'overloaded' }))
      .toEqual([{ type: 'api-retry', key: 'k', attempt: 2, maxRetries: 3, error: 'overloaded', status: 529, delayMs: 500 }])
    expect(translator.translate({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', overageStatus: 'rejected' } })).toEqual([])
    expect(translator.translate({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 1797213600 } }))
      .toEqual([{ type: 'usage-rejected', resetsAt: '2026-12-14T02:00:00.000Z' }])
    expect(translator.translate({ type: 'stream_event' })).toEqual([])
    expect(parseFrame('not json')).toBeUndefined()
  })
})

describe('Bash hook', () => {
  const event = (input: Record<string, unknown>, tool = 'Bash') => ({ tool_name: tool, tool_input: input })
  const worker = { capMs: 5000, noWait: false, noWaitMaxMs: NO_WAIT_MAX_TIMEOUT_MS }
  const router = { ...worker, noWait: true }
  it('sets the cap when there is no timeout and lowers a longer one, leaving the rest of the input alone', () => {
    expect(decideBash(event({ command: 'make' }), worker)).toEqual({ action: 'allow', input: { command: 'make', timeout: 5000 } })
    expect(decideBash(event({ command: 'make', timeout: 60000, description: 'd' }), worker)).toEqual({ action: 'allow', input: { command: 'make', timeout: 5000, description: 'd' } })
    expect(decideBash(event({ command: 'make', timeout: 2000 }), worker)).toEqual({ action: 'allow', input: { command: 'make', timeout: 2000 } })
  })
  it('leaves a background command alone: it does not hold the turn, so the foreground cap does not apply', () => {
    expect(decideBash(event({ command: 'make', run_in_background: true }), worker)).toEqual({ action: 'pass' })
    expect(decideBash(event({ command: 'make', run_in_background: true, timeout: 600000 }), router)).toEqual({ action: 'pass' })
    expect(decideBash(event({ command: 'sleep 9', run_in_background: true }), router).action).toBe('deny')
  })
  it('leaves other tools and unreadable events alone', () => {
    expect(decideBash(event({ file_path: '/x' }, 'Read'), router)).toEqual({ action: 'pass' })
    expect(decideBash(undefined, router)).toEqual({ action: 'pass' })
    expect(hookOutput({ action: 'pass' })).toBeUndefined()
  })
  it('makes the router refuse sleep and a timeout above 30 s', () => {
    for (const command of ['sleep 5', 'make; sleep 1', 'a && sleep 2', '(sleep 3)', 'echo $(sleep 1)']) expect(decideBash(event({ command }), router).action).toBe('deny')
    expect(decideBash(event({ command: 'make', timeout: 40000 }), router).action).toBe('deny')
    expect(decideBash(event({ command: 'make', timeout: 20000 }), router)).toEqual({ action: 'allow', input: { command: 'make', timeout: 5000 } })
    expect(decideBash(event({ command: 'echo sleeping' }), router).action).toBe('allow')
    expect(decideBash(event({ command: 'sleep 5' }), worker).action).toBe('allow')
  })
  it('reads its limits from the command line the backend writes', () => {
    expect(parseHookArgs(['--cap-ms', '5000', '--no-wait', '--no-wait-max-ms', '30000'])).toEqual({ capMs: 5000, noWait: true, noWaitMaxMs: 30000 })
    expect(parseHookArgs([])).toEqual({ capMs: 5000, noWait: false, noWaitMaxMs: 30000 })
  })
  it('answers on stdout in the shape claude expects when run as a command', () => {
    const run = (input: unknown, ...args: string[]) => spawnSync(process.execPath, [here('../src/backend/hook-bash.ts'), ...args], { input: JSON.stringify(input), encoding: 'utf8' })
    const capped = run(event({ command: 'make', timeout: 60000 }), '--cap-ms', '5000')
    expect(JSON.parse(capped.stdout)).toEqual({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput: { command: 'make', timeout: 5000 } } })
    const denied = run(event({ command: 'sleep 9' }), '--cap-ms', '5000', '--no-wait')
    expect(JSON.parse(denied.stdout).hookSpecificOutput).toMatchObject({ permissionDecision: 'deny', permissionDecisionReason: expect.stringContaining('sleep') })
    expect(run(event({}, 'Read')).stdout).toBe('')
  })
})

let privateDir: string
beforeEach(() => { privateDir = mkdtempSync(join(tmpdir(), 'private-dir-')) })
afterEach(() => { rmSync(privateDir, { recursive: true, force: true }) })

describe('preparePrivateDir', () => {
  it('creates a 0700 directory and accepts it again', () => {
    const target = join(privateDir, 'a')
    preparePrivateDir(target)
    expect(statSync(target).mode & 0o777).toBe(0o700)
    expect(() => preparePrivateDir(target)).not.toThrow()
  })
  it('refuses a pre-existing directory that others can enter', () => {
    const target = join(privateDir, 'a')
    mkdirSync(target); chmodSync(target, 0o755)
    expect(() => preparePrivateDir(target)).toThrow(/mode/)
  })
  it('refuses a symlink, even to a private directory', () => {
    mkdirSync(join(privateDir, 'real'), { mode: 0o700 })
    symlinkSync(join(privateDir, 'real'), join(privateDir, 'link'))
    expect(() => preparePrivateDir(join(privateDir, 'link'))).toThrow(/symlink|not a directory/)
  })
  it('refuses a directory owned by someone else', () => {
    const target = join(privateDir, 'a')
    expect(() => preparePrivateDir(target, (process.getuid?.() ?? 0) + 1)).toThrow(/owned/)
  })
})
