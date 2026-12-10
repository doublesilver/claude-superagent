import { request } from 'node:http'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { z } from 'zod'
import { ManagementServer } from '../src/app/server.ts'
import { PromptConflict } from '../src/app/prompts.ts'
import { SettingsConflict } from '../src/app/settings.ts'
import type { HttpHost } from '../src/app/http.ts'
import { SettingsSchema } from '../src/policy.ts'
import { SetupError } from '../src/setup.ts'

type Headers = Record<string, string | undefined>
const servers: ManagementServer[] = []
afterEach(async () => { await Promise.all(servers.splice(0).map(server => server.close())) })
/** Start the management server on a free loopback port and return a request helper that includes default panel headers. */
async function serve(runtime: Partial<Record<keyof HttpHost, unknown>>, options: { configFile?: string } = {}) {
  const server = new ManagementServer({ ready: Promise.resolve(), ...runtime } as unknown as HttpHost, { panelDir: tmpdir(), ...options })
  servers.push(server); await server.listen()
  return (method: string, path: string, body?: unknown, headers: Headers = {}) => new Promise<{ status: number; body: Record<string, unknown> }>(
    (resolve, reject) => {
      const sent = Object.fromEntries(Object.entries({ host: `127.0.0.1:${server.port}`, 'x-orchestrator-request': '1', ...headers })
        .filter((entry): entry is [string, string] => entry[1] !== undefined))
      const req = request({ host: '127.0.0.1', port: server.port, method, path: `/orchestrator/api/${path}`, headers: sent }, res => {
        const chunks: Buffer[] = []
        res.on('data', chunk => chunks.push(chunk))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown> }))
      })
      req.on('error', reject)
      req.end(body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body))
    })
}

it('answers each kind of failure with its own status', async () => {
  const saves: unknown[] = []
  const call = await serve({
    store: { tickets: { get: () => undefined }, blockRevision: () => 0 },
    sources: { instances: () => [{ id: 'github' }] },
    settings: { save: async (...args: unknown[]) => {
      saves.push(args)
      if (args[1] === 'stale') throw new SettingsConflict('Settings changed. Reload before saving.')
      if (args[1] === 'invalid') z.object({ maxWorkers: z.number() }).parse({})
      if (args[1] === 'refused') throw new SetupError('agentCliUnset')
      if (args[1] === 'broken') throw new Error('disk full')
      return { saved: true, revision: 1, restarting: false }
    } },
  })
  expect(await call('PUT', 'settings/executor', { value: 'stale', revision: 0 })).toMatchObject({ status: 409 })
  expect(await call('PUT', 'settings/executor', { value: 'invalid', revision: 0 })).toMatchObject({ status: 400, body: { issues: [{ path: 'maxWorkers' }] } })
  expect(await call('PUT', 'settings/source:github', { value: 'refused', revision: 0 })).toMatchObject({ status: 400, body: { setup: { code: 'agentCliUnset', place: 'github' } } })
  expect(await call('PUT', 'settings/executor', { value: 'broken', revision: 0 })).toEqual({ status: 500, body: { error: 'disk full' } })
  // Block names are validated before calling settings.save: reject unknown blocks or non-existent Sources.
  expect(await call('PUT', 'settings/pause', { value: {}, revision: 0 })).toMatchObject({ status: 400 })
  expect(await call('PUT', 'settings/source:feishu', { value: {}, revision: 0 })).toEqual({ status: 404, body: { error: 'Source not found' } })
  expect(saves).toHaveLength(4)
  expect(await call('POST', 'tickets/t9/retry')).toEqual({ status: 404, body: { error: 'Ticket not found' } })
  expect(await call('GET', 'nothing/here')).toEqual({ status: 404, body: { error: 'Unknown operation' } })
  expect(await call('POST', 'executor/pause', 'not json')).toEqual({ status: 400, body: { error: 'The request body is not JSON' } })
})

it('decodes path parameters and parses each route\'s query', async () => {
  const seen: unknown[] = []
  const call = await serve({
    store: { settings: () => SettingsSchema.parse({}),
      read: { decisions: (filter: unknown, offset: number, limit: number) => { seen.push({ filter, offset, limit }); return { items: [], more: false } } } },
    links: () => () => ({ url: '', label: { zh: '', en: '' } }),
    engine: { unsubscribe: (key: string) => { seen.push(key); return true } },
    sessions: { delivery: async () => 'injected' },
  })
  expect(await call('POST', `threads/${encodeURIComponent('feishu:oc_1:om/root')}/unsubscribe`)).toMatchObject({ status: 200, body: { context_delivery: 'injected' } })
  // Invalid offsets default to 0, and limits above the route maximum are clamped.
  expect(await call('GET', 'decisions?kind=accept%2Creopen&limit=500&offset=x&window=24h')).toEqual({ status: 200, body: { items: [], next_offset: null } })
  expect(seen).toEqual(['feishu:oc_1:om/root', { filter: { kinds: ['accept', 'reopen'], since: expect.any(String) }, offset: 0, limit: 200 }])
})

it('answers only a same-origin request from the panel', async () => {
  const call = await serve({ sessions: { delivery: async () => 'injected' }, engine: { unsubscribe: () => true } })
  const post = (headers: Headers) => call('POST', 'threads/github%3A1/unsubscribe', undefined, headers)
  for (const headers of [{ 'x-orchestrator-request': undefined }, { origin: 'http://evil.example' },
    { origin: 'http://localhost:1' }]) {
    expect(await post(headers), JSON.stringify(headers)).toEqual({ status: 403,
      body: { error: 'Same-origin management request required' } })
  }
  expect(await post({})).toMatchObject({ status: 200 })
})

it('answers a prompt save that lost a race with 409, and a settings body over 128 KiB with 400', async () => {
  const saves: unknown[] = []
  const call = await serve({
    machine: { promptMaxChars: { get: () => 100_000 } },
    store: { atomic: (work: () => unknown) => work(), blockRevision: () => 0 },
    prompts: { save: () => { throw new PromptConflict('Prompt version changed to 3; compare the latest version before saving') } },
    sessions: { notify: () => {}, delivery: async () => 'injected' },
    settings: { save: async (...args: unknown[]) => { saves.push(args); return { saved: true, revision: 1, restarting: false } } },
  })
  expect(await call('PUT', 'prompts', { config: {}, baseRevision: 2 }))
    .toEqual({ status: 409, body: { error: 'Prompt version changed to 3; compare the latest version before saving' } })
  const value = { prepare: 'x'.repeat(128 * 1024) }
  expect(await call('PUT', 'settings/executor', { value, revision: 0 })).toEqual({ status: 400,
    body: { error: `Request exceeds ${128 * 1024} bytes` } })
  expect(saves).toEqual([])
})

it('serves a Session transcript through the host, with the key as the panel sent it', async () => {
  const asked: string[] = []
  const entries = [{ type: 'user', message: { content: 'hi' } }]
  const call = await serve({ transcript: async (key: string) => { asked.push(key); return key === 'worker-t1' ? entries : [] } })
  expect(await call('GET', `sessions/${encodeURIComponent('worker-t1')}/transcript`)).toEqual({ status: 200, body: { key: 'worker-t1', entries } })
  expect(await call('GET', 'sessions/unknown/transcript')).toEqual({ status: 200, body: { key: 'unknown', entries: [] } })
  expect(asked).toEqual(['worker-t1', 'unknown'])
})

it('reads and writes the machine limits of the configuration file atomically, mode 0600, keeping its other keys', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'deployment-'))
  const file = join(dir, 'config.json')
  try {
    writeFileSync(file, JSON.stringify({ port: 4400, limits: { promptMaxChars: 5000 } }), { mode: 0o644 })
    const call = await serve({}, { configFile: file })
    const first = await call('GET', 'deployment')
    expect(first).toMatchObject({ status: 200, body: { writable: true, limits: { promptMaxChars: 5000 } } })
    const revision = first.body.revision as number
    expect(typeof revision).toBe('number')
    expect(await call('PUT', 'deployment', { revision, limits: { promptMaxChars: null, admissionContextMaxPages: 7 } }))
      .toEqual({ status: 200, body: { saved: true, restarting: false } })
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ port: 4400, limits: { admissionContextMaxPages: 7 } })
    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(readdirSync(dir)).toEqual(['config.json'])
    // The same revision again is stale: the file changed, so nothing is written.
    expect(await call('PUT', 'deployment', { revision, limits: { admissionContextMaxPages: 9 } })).toEqual({ status: 200, body: { saved: false, restarting: false } })
    expect(JSON.parse(readFileSync(file, 'utf8')).limits).toEqual({ admissionContextMaxPages: 7 })
    // A value the configuration would reject, and a key that is not a machine limit, are 400 and leave the file alone.
    const current = ((await call('GET', 'deployment')).body.revision as number)
    expect(await call('PUT', 'deployment', { revision: current, limits: { admissionContextTimeoutMs: 999_999 } })).toMatchObject({ status: 400 })
    expect(await call('PUT', 'deployment', { revision: current, limits: { port: 1 } })).toMatchObject({ status: 400 })
    expect(JSON.parse(readFileSync(file, 'utf8')).limits).toEqual({ admissionContextMaxPages: 7 })
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

it('saves through a symlinked configuration file, keeping the link, and reports a missing directory as the server\'s problem', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'deployment-'))
  try {
    mkdirSync(join(dir, 'dotfiles'))
    const real = join(dir, 'dotfiles', 'config.json'), link = join(dir, 'config.json')
    writeFileSync(real, JSON.stringify({ limits: { promptMaxChars: 5000 } }))
    symlinkSync(real, link)
    const call = await serve({}, { configFile: link })
    const { revision } = (await call('GET', 'deployment')).body as { revision: number }
    expect(await call('PUT', 'deployment', { revision, limits: { promptMaxChars: 2000 } })).toMatchObject({ status: 200, body: { saved: true } })
    expect(lstatSync(link).isSymbolicLink()).toBe(true)
    expect(JSON.parse(readFileSync(real, 'utf8'))).toEqual({ limits: { promptMaxChars: 2000 } })
    expect(readdirSync(join(dir, 'dotfiles'))).toEqual(['config.json'])

    const missing = await serve({}, { configFile: join(dir, 'gone', 'config.json') })
    const first = await missing('GET', 'deployment')
    const saved = await missing('PUT', 'deployment', { revision: first.body.revision, limits: { promptMaxChars: 2000 } })
    expect(saved.status).toBe(500)
    expect(saved.body.error).toContain(join(dir, 'gone'))
    expect(saved.body.error).toContain('does not exist')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

it('creates the configuration file on the first save, and reports read-only when the server has no file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'deployment-'))
  const file = join(dir, 'config.json')
  try {
    const call = await serve({}, { configFile: file })
    const first = await call('GET', 'deployment')
    expect(first.body).toMatchObject({ writable: true, limits: {} })
    expect(await call('PUT', 'deployment', { revision: first.body.revision, limits: { promptMaxChars: 2000 } })).toMatchObject({ body: { saved: true } })
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ limits: { promptMaxChars: 2000 } })
    const readOnly = await serve({})
    expect(await readOnly('GET', 'deployment')).toMatchObject({ status: 200, body: { writable: false, limits: {} } })
    expect(await readOnly('PUT', 'deployment', { revision: 0, limits: { promptMaxChars: 2000 } })).toEqual({ status: 200, body: { saved: false, restarting: false } })
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
