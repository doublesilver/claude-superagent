import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import type { HttpHost } from '../src/app/http.ts'
import { ManagementServer } from '../src/app/server.ts'

let dir: string, server: ManagementServer
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'panel-'))
  await mkdir(join(dir, 'panel')); await writeFile(join(dir, 'panel', 'index.html'), '<p>panel</p>'); await writeFile(join(dir, 'secret.txt'), 'secret')
  await symlink(join(dir, 'secret.txt'), join(dir, 'panel', 'link.txt'))
  server = new ManagementServer({ ready: Promise.resolve(), health: { a: { ok: true } } } as unknown as HttpHost, { panelDir: join(dir, 'panel') })
  await server.listen()
})
afterEach(async () => { await server.close(); await rm(dir, { recursive: true, force: true }) })

const get = (path: string, headers: Record<string, string> = {}) => new Promise<{ status: number; text: string }>((resolve, reject) => {
  const req = request({ host: '127.0.0.1', port: server.port, path, headers: { host: `127.0.0.1:${server.port}`, ...headers } }, res => {
    const chunks: Buffer[] = []
    res.on('data', chunk => chunks.push(chunk)); res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }))
  })
  req.on('error', reject); req.end()
})
const panelHeaders = (extra: Record<string, string> = {}) => ({ 'x-orchestrator-request': '1', ...extra })

it('serves the panel and the API on loopback with the right Host', async () => {
  expect(await get('/')).toEqual({ status: 200, text: '<p>panel</p>' })
  expect(await get('/orchestrator/api/health', panelHeaders({ host: `localhost:${server.port}`, origin: `http://localhost:${server.port}` })))
    .toMatchObject({ status: 200 })
})
it('refuses a request whose Host is not loopback with this port, including static files', async () => {
  for (const host of ['evil.example', `evil.example:${server.port}`, '127.0.0.1:1', '127.0.0.1']) {
    expect(await get('/', { host }), host).toMatchObject({ status: 403 })
    expect(await get('/orchestrator/api/health', panelHeaders({ host })), host).toMatchObject({ status: 403 })
  }
})
it('refuses a cross-origin or header-less API request', async () => {
  const forged = { status: 403, text: JSON.stringify({ error: 'Same-origin management request required' }) }
  expect(await get('/orchestrator/api/health', panelHeaders({ origin: 'http://evil.example' }))).toEqual(forged)
  expect(await get('/orchestrator/api/health')).toEqual(forged)
})
it('refuses static paths that leave the panel directory', async () => {
  for (const path of ['/../secret.txt', '/%2e%2e/secret.txt', '/..%2fsecret.txt', '/%2e%2e%2fsecret.txt', '/link.txt', '/a%00b']) {
    const { status, text } = await get(path)
    expect(status, path).toBe(404); expect(text, path).not.toContain('secret')
  }
})
it('answers the not-yet-wired routes with 501', async () => {
  expect(await get('/orchestrator/api/deployment', panelHeaders())).toMatchObject({ status: 501 })
})
