/** Loopback-only HTTP server for the management API and the web panel's static files. */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { readFile, realpath } from 'node:fs/promises'
import { extname, join, sep } from 'node:path'
import { apiHandler, type HttpHost } from './http.ts'

const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.map': 'application/json' }
const API = '/orchestrator/api/'

function reject(res: ServerResponse, status: number, error: string): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify({ error }))
}
/** Resolves a request path to a file inside `root`, or undefined when it escapes (including through symlinks) or does not exist. */
async function contained(root: string, pathname: string): Promise<string | undefined> {
  let decoded: string
  try { decoded = decodeURIComponent(pathname) } catch { return undefined }
  if (decoded.includes('\0')) return undefined
  const target = await realpath(join(root, decoded.endsWith('/') ? `${decoded}index.html` : decoded)).catch(() => undefined)
  return target !== undefined && (target === root || target.startsWith(root + sep)) ? target : undefined
}

export interface ManagementServerOptions {
  /** Directory holding the built panel (`lib/panel`). */
  panelDir: string
  /** Port to listen on; 0 picks a free one. */
  port?: number
  /** The configuration file the Deployment page may edit; without it the page is read-only. */
  configFile?: string
}
/**
 * Serves `/orchestrator/api/*` and the panel's static files on 127.0.0.1 only.
 * Every request, static ones included, must carry a loopback Host header so DNS rebinding cannot reach it.
 */
export class ManagementServer {
  readonly #server: Server
  readonly #panelDir: string
  readonly #port: number
  #handle: (req: IncomingMessage, res: ServerResponse, port: number) => Promise<void>
  constructor(runtime: HttpHost, options: ManagementServerOptions) {
    this.#panelDir = options.panelDir; this.#port = options.port ?? 0
    this.#handle = apiHandler(runtime, { configFile: options.configFile })
    this.#server = createServer((req, res) => { void this.#dispatch(req, res).catch(error => {
      if (!res.headersSent) reject(res, 500, error instanceof Error ? error.message : String(error)); else res.end()
    }) })
  }
  /** The bound port; throws before `listen` resolves. */
  get port(): number {
    const address = this.#server.address()
    if (address === null || typeof address === 'string') throw new Error('Management server is not listening')
    return address.port
  }
  /** Starts listening on 127.0.0.1 and resolves once bound. */
  listen(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.#server.once('error', reject)
      this.#server.listen(this.#port, '127.0.0.1', () => { this.#server.off('error', reject); resolve() })
    })
  }
  /** Stops accepting connections and drops open ones. */
  close(): Promise<void> {
    return new Promise(resolve => { this.#server.close(() => resolve()); this.#server.closeAllConnections() })
  }
  async #dispatch(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const port = this.port
    if (req.headers.host !== `127.0.0.1:${port}` && req.headers.host !== `localhost:${port}`) { reject(res, 403, 'Host not allowed'); return }
    const { pathname } = new URL(req.url ?? '/', 'http://localhost')
    if (pathname.startsWith(API)) { await this.#handle(req, res, port); return }
    if (req.method !== 'GET' && req.method !== 'HEAD') { reject(res, 405, 'Method not allowed'); return }
    const root = await realpath(this.#panelDir).catch(() => undefined)
    const file = root === undefined ? undefined : await contained(root, pathname === '/orchestrator' ? '/' : pathname.replace(/^\/orchestrator\//, '/'))
    if (file === undefined) { reject(res, 404, 'Not found'); return }
    const body = await readFile(file)
    res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream', 'x-content-type-options': 'nosniff',
      'cache-control': 'no-store' })
    res.end(req.method === 'HEAD' ? undefined : body)
  }
}
