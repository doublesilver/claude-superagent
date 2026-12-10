/**
 * The host's tools over Streamable HTTP MCP on 127.0.0.1, for CLI sessions (PORT-PLAN 3.2, 3.3, 5.4).
 * Each session gets its own unguessable path `/mcp/<token>`; the token identifies the caller and fixes the tools it can see, so a worker
 * token cannot reach router tools and the router token is never shared with a worker. Stateless: one server and transport per request.
 */
import { randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, McpError } from '@modelcontextprotocol/sdk/types.js'
import { listTools, MCP_SERVER, parseArgs } from './host-tools.ts'
import type { HostTool, Role, SessionKey } from './types.ts'

/** What a token stands for. */
interface Registration {
  key: SessionKey
  role: Role
  tools: Map<string, HostTool>
}
const text = (value: string) => ({ content: [{ type: 'text' as const, text: value }] })
const stringify = (value: unknown): string => typeof value === 'string' ? value : JSON.stringify(value ?? null)

/** Loopback MCP endpoint for host tools; tokens come from `register` and die with `unregister`. */
export class McpHttpHost {
  private http: HttpServer | undefined
  private starting: Promise<void> | undefined
  private readonly byToken = new Map<string, Registration>()
  private readonly tokenOf = new Map<SessionKey, string>()
  /** Port the server listens on; throws before `start`. */
  get port(): number {
    if (!this.http) throw new Error('the MCP host has not started')
    return (this.http.address() as AddressInfo).port
  }
  /** Starts listening on a free loopback port; calling it again waits for the first call. */
  start(): Promise<void> {
    this.starting ??= new Promise<void>((resolve, reject) => {
      const http = createServer((req, res) => { void this.handle(req, res).catch(() => { if (!res.headersSent) res.writeHead(500).end(); else res.end() }) })
      http.once('error', reject)
      http.listen(0, '127.0.0.1', () => { this.http = http; resolve() })
    })
    return this.starting
  }
  /** Gives `key` a fresh token (an earlier one stops working) that reaches exactly `tools`. Returns the URL for `--mcp-config`. */
  register(key: SessionKey, role: Role, tools: readonly HostTool[]): { token: string; url: string } {
    this.unregister(key)
    const token = randomBytes(16).toString('hex')
    this.byToken.set(token, { key, role, tools: new Map(tools.map(tool => [tool.name, tool])) })
    this.tokenOf.set(key, token)
    return { token, url: `http://127.0.0.1:${this.port}/mcp/${token}` }
  }
  /** Revokes the token of `key`; later requests with it get 404. */
  unregister(key: SessionKey): void {
    const token = this.tokenOf.get(key)
    if (token) this.byToken.delete(token)
    this.tokenOf.delete(key)
  }
  /** Stops listening and revokes every token. */
  async close(): Promise<void> {
    this.byToken.clear()
    this.tokenOf.clear()
    const http = this.http
    this.http = undefined
    this.starting = undefined
    if (!http) return
    http.closeAllConnections()
    await new Promise<void>(resolve => { http.close(() => { resolve() }) })
  }
  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const reply = (status: number, body: string) => { res.writeHead(status, { 'content-type': 'application/json' }).end(body) }
    // A browser page on another origin could reach loopback through DNS rebinding; its Host header would not be ours.
    if (req.headers.host !== `127.0.0.1:${this.port}`) return reply(403, '{"error":"forbidden"}')
    const match = /^\/mcp\/([0-9a-f]{32})$/.exec((req.url ?? '').split('?')[0] ?? '')
    const registration = match ? this.byToken.get(match[1]!) : undefined
    // The same answer for a missing and a wrong token, so the response does not say which part was close.
    if (!registration) return reply(404, '{"error":"not found"}')
    if (req.method !== 'POST') return reply(405, '{"error":"method not allowed"}')
    const abort = new AbortController()
    res.once('close', () => { if (!res.writableFinished) abort.abort() })
    const server = this.serverFor(registration, abort.signal)
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
    res.once('close', () => { void transport.close(); void server.close() })
    await server.connect(transport)
    await transport.handleRequest(req, res)
  }
  private serverFor(registration: Registration, signal: AbortSignal): Server {
    const server = new Server({ name: MCP_SERVER, version: '1.0.0' }, { capabilities: { tools: {} } })
    server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: listTools([...registration.tools.values()]) }))
    server.setRequestHandler(CallToolRequestSchema, async request => {
      const tool = registration.tools.get(request.params.name)
      if (!tool) throw new McpError(ErrorCode.InvalidParams, `unknown tool: ${request.params.name}`)
      const args = parseArgs(tool, request.params.arguments)
      if (!args.ok) return { ...text(args.error), isError: true }
      try { return text(stringify(await tool.execute(args.value, signal, registration.key))) }
      catch (error) { return { ...text(error instanceof Error ? error.message : String(error)), isError: true } }
    })
    return server
  }
}
