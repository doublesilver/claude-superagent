/** The loopback MCP host: no token, no access; each token reaches only its own session's tools. */
import { request } from 'node:http'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { McpHttpHost } from '../src/backend/mcp-http.ts'
import type { HostTool } from '../src/backend/types.ts'

const calls: { tool: string; args: unknown; caller: string }[] = []
const tool = (name: string, run: (args: any) => unknown = () => 'ok'): HostTool => ({ name, description: name, schema: z.object({ text: z.string().optional() }),
  execute: async (args, _signal, caller) => { calls.push({ tool: name, args, caller }); return run(args) } })
const ROUTE = tool('orchestrator_route'), REPORT = tool('worker_report', args => ({ got: args }))

describe('McpHttpHost', () => {
  let host: McpHttpHost
  let router: { token: string; url: string }
  let worker: { token: string; url: string }
  const clients: Client[] = []
  const connect = async (url: string) => {
    const client = new Client({ name: 'test', version: '0' })
    clients.push(client)
    await client.connect(new StreamableHTTPClientTransport(new URL(url)))
    return client
  }
  beforeEach(async () => {
    calls.length = 0
    host = new McpHttpHost()
    await host.start()
    router = host.register('orchestrator-x', 'orchestrator', [ROUTE])
    worker = host.register('worker-t1', 'worker', [REPORT, tool('boom', () => { throw new Error('exploded') })])
  })
  afterEach(async () => {
    await Promise.all(clients.splice(0).map(client => client.close()))
    await host.close()
  })

  it('answers 404 for a missing, malformed or unknown token, and never serves a path outside /mcp/<token>', async () => {
    const base = `http://127.0.0.1:${host.port}`
    for (const path of ['/mcp', '/mcp/', '/mcp/short', `/mcp/${'0'.repeat(32)}`, '/', `/other/${worker.token}`]) {
      const response = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
      expect(response.status, path).toBe(404)
    }
  })
  it('answers 405 to a GET even with a valid token (stateless, no event stream)', async () => {
    expect((await fetch(worker.url)).status).toBe(405)
  })
  it('refuses a request whose Host header is not the loopback address (DNS rebinding)', async () => {
    const status = await new Promise<number>((resolve, reject) => {
      const req = request(worker.url, { method: 'POST', headers: { host: 'evil.example', 'content-type': 'application/json' } }, res => { resolve(res.statusCode ?? 0); res.resume() })
      req.once('error', reject)
      req.end('{}')
    })
    expect(status).toBe(403)
  })
  it('issues a different unguessable token per session, 128 bits in hex, on 127.0.0.1', () => {
    expect(router.token).toMatch(/^[0-9a-f]{32}$/)
    expect(new Set([router.token, worker.token]).size).toBe(2)
    expect(router.url).toBe(`http://127.0.0.1:${host.port}/mcp/${router.token}`)
  })
  it('shows a worker only its own tools, runs them with the caller key, and refuses the router tools', async () => {
    const client = await connect(worker.url)
    expect((await client.listTools()).tools.map(item => item.name)).toEqual(['worker_report', 'boom'])
    const result = await client.callTool({ name: 'worker_report', arguments: { text: 'hi' } })
    expect(result).toMatchObject({ content: [{ type: 'text', text: '{"got":{"text":"hi"}}' }] })
    expect(calls).toEqual([{ tool: 'worker_report', args: { text: 'hi' }, caller: 'worker-t1' }])
    await expect(client.callTool({ name: 'orchestrator_route', arguments: {} })).rejects.toThrow('unknown tool')
    expect(calls).toHaveLength(1)
  })
  it('keeps the router token away from worker tools too', async () => {
    const client = await connect(router.url)
    expect((await client.listTools()).tools.map(item => item.name)).toEqual(['orchestrator_route'])
    await expect(client.callTool({ name: 'worker_report', arguments: {} })).rejects.toThrow('unknown tool')
    await client.callTool({ name: 'orchestrator_route', arguments: {} })
    expect(calls).toEqual([{ tool: 'orchestrator_route', args: {}, caller: 'orchestrator-x' }])
  })
  it('reports a throwing tool and bad arguments to the model as tool errors, without the stack', async () => {
    const client = await connect(worker.url)
    expect(await client.callTool({ name: 'boom', arguments: {} })).toMatchObject({ isError: true, content: [{ text: 'exploded' }] })
    const bad = await client.callTool({ name: 'worker_report', arguments: { text: 3 } })
    expect(bad.isError).toBe(true)
    expect(calls.map(call => call.tool)).toEqual(['boom'])
  })
  it('passes an image result through as MCP image content, and content arrays as they are, instead of their JSON as text', async () => {
    const image = { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' }
    const blocks = [{ type: 'text', text: 'caption' }, image]
    const pictures = host.register('worker-t3', 'worker', [tool('picture', () => image), tool('album', () => blocks), tool('card', () => ({ type: 'image' }))])
    const client = await connect(pictures.url)
    expect((await client.callTool({ name: 'picture', arguments: {} })).content).toEqual([image])
    expect((await client.callTool({ name: 'album', arguments: {} })).content).toEqual(blocks)
    // An object that only looks like a block stays data.
    expect((await client.callTool({ name: 'card', arguments: {} })).content).toEqual([{ type: 'text', text: '{"type":"image"}' }])
  })
  it('revokes a token on unregister, and a new registration replaces the old token', async () => {
    host.unregister('worker-t1')
    expect((await fetch(worker.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status).toBe(404)
    const first = host.register('worker-t2', 'worker', [REPORT])
    const second = host.register('worker-t2', 'worker', [REPORT])
    expect(second.token).not.toBe(first.token)
    expect((await fetch(first.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status).toBe(404)
  })
  it('stops listening on close', async () => {
    const url = worker.url
    await host.close()
    await expect(fetch(url, { method: 'POST', body: '{}' })).rejects.toThrow()
    host = new McpHttpHost()
  })
})
