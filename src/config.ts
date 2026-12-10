/** Machine configuration file `~/.config/claude-superagent/config.json`: validated, never holds secrets, re-read when the file changes. */
import { readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { DEFAULT_ALLOWED_DOMAINS, defaultAgentSecretPaths, homeSecretPaths, overlapsDenied } from './backend/profiles.ts'
import { LIMITS } from './limits.ts'

/** A value read on each use, so a changed configuration applies without a restart. */
export interface Volatile<T> { get(): T }

const absolute = z.string().regex(/^\//, 'must be an absolute path')
const range = (bounds: { min: number; max: number }) => z.number().int().min(bounds.min).max(bounds.max)
/**
 * A `sandbox.network.allowedDomains` entry: a host name or `*.` wildcard, optionally with `:port`. Loopback and local names are refused,
 * as are IP literals and a bare `*`: the management API and the host's MCP server listen on 127.0.0.1, and a worker must not reach them.
 */
const domain = z.string().regex(/^(\*\.)?[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+(:\d{1,5})?$/, 'must be a host name or *.domain, with an optional :port')
  .refine(value => !/^[\d.]+(:\d+)?$/.test(value) && !/(^|\.)localhost(:\d+)?$/i.test(value), 'must not be an IP address or a localhost name')
/** Configuration file schema. Strict at every level so a misspelled or secret-shaped key is an error instead of being silently ignored. */
export const ConfigSchema = z.strictObject({
  stateDir: absolute.default(join(homedir(), 'Library', 'Application Support', 'claude-superagent')),
  port: z.number().int().min(1).max(65535).default(4317),
  backend: z.enum(['cli', 'sdk']).default('cli'),
  claudePath: z.string().min(1).default('claude'),
  /** How long a worker's `claude` process may sit idle before it is closed and resumed by the next delivery; 0 keeps it. Read at startup. */
  idleTtlMs: range(LIMITS.idleTtlMs).default(120000),
  models: z.strictObject({ orchestrator: z.string().min(1).default('opus'), worker: z.string().min(1).default('sonnet') }).prefault({}),
  limits: z.strictObject({
    promptMaxChars: range(LIMITS.promptMaxChars).default(100000),
    admissionContextMaxPages: range(LIMITS.admissionContextMaxPages).default(10),
    admissionContextTimeoutMs: range(LIMITS.admissionContextTimeoutMs).default(15000),
  }).prefault({}),
  sources: z.strictObject({ feishu: z.strictObject({ enabled: z.boolean().default(false) }).prefault({}) }).prefault({}),
  /** What sessions may not read beyond the built-in secret locations, and which hosts their sandboxed commands may reach. Read at startup. */
  isolation: z.strictObject({
    extraDenyPaths: z.array(absolute).default([]),
    allowedDomains: z.array(domain).default([...DEFAULT_ALLOWED_DOMAINS]),
    /** The agent's own gh and lark-cli credential directories: every Read tool and the main Session's shell are denied them; a worker's shell reads them. */
    agentSecretPaths: z.array(absolute).default(() => defaultAgentSecretPaths()),
  }).prefault({}).superRefine((isolation, context) => {
    // The agent's credential paths are re-opened to workers, so none may overlap what the operator keeps denied.
    const denied = [...homeSecretPaths(), ...isolation.extraDenyPaths, configPath()]
    for (const path of isolation.agentSecretPaths)
      if (overlapsDenied(path, denied)) context.addIssue({ code: 'custom', path: ['agentSecretPaths'], message: `${path} equals, contains or lies inside a path that is denied to sessions` })
  }),
  /** Whether Claude Code adds its Co-Authored-By trailer and pull request attribution to the agent's commits and PRs. Read at startup. */
  attribution: z.boolean().default(false),
})
export type SuperagentConfig = z.infer<typeof ConfigSchema>

/** Keys of the previous configuration format and where their values live now; named in the error so an old file is fixable. */
const MOVED: Record<string, string> = {
  repository: 'on the GitHub Source', branchPrefix: 'in the prepare command of the Execution settings', github: 'on the GitHub Source',
  feishu: 'on the Feishu Source', author: 'prompt text', repositoryPath: 'in the prepare command of the Execution settings',
  worktreeRoot: 'the ticket directory of the Execution settings', blockedCommands: 'in the Execution settings',
  promptMaxChars: 'under limits', admissionContextMaxPages: 'under limits', admissionContextTimeoutMs: 'under limits',
}

/** Default location of the configuration file. */
export const configPath = (): string => join(homedir(), '.config', 'claude-superagent', 'config.json')

/** Validate a parsed configuration, rejecting unknown keys (naming where deprecated keys moved). */
export function parseConfig(raw: unknown): SuperagentConfig {
  if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
    const unknown = Object.keys(raw).filter(key => !(key in ConfigSchema.shape))
    if (unknown.length) throw new Error(`claude-superagent configuration has keys it does not use: ${unknown.map(key => MOVED[key] ? `${key} (now ${MOVED[key]})` : key).join(', ')}`)
  }
  const result = ConfigSchema.safeParse(raw)
  if (!result.success) throw new Error(`claude-superagent configuration is invalid: ${result.error.issues.map(issue => `${issue.path.join('.') || '(root)'}: ${issue.message}`).join('; ')}`)
  return result.data
}

/** Read and validate the file. A missing file means all defaults; an unreadable or invalid one throws. */
export function loadConfig(file: string = configPath()): SuperagentConfig {
  let text: string
  try { text = readFileSync(file, 'utf8') } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return parseConfig({})
    throw error
  }
  let raw: unknown
  try { raw = JSON.parse(text) } catch (error) { throw new Error(`${file} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`) }
  return parseConfig(raw)
}

const stamp = (file: string): string => { try { const { mtimeMs, size } = statSync(file); return `${mtimeMs}:${size}` } catch { return 'missing' } }

/**
 * Configuration that follows its file: each `get()` compares the file's timestamp and size and re-reads on change.
 * A change that does not validate is reported to `onError` and the last good configuration stays in force.
 * `stateDir` is fixed at startup because the plugin owns its lock and database; later edits to it apply after a restart.
 */
export function watchConfig(file: string = configPath(), onError: (error: Error) => void = () => {}): Volatile<SuperagentConfig> {
  let current = loadConfig(file)
  const stateDir = current.stateDir
  let seen = stamp(file)
  return {
    get() {
      const now = stamp(file)
      if (now !== seen) {
        seen = now
        try { current = { ...loadConfig(file), stateDir } } catch (error) { onError(error instanceof Error ? error : new Error(String(error))) }
      }
      return current
    },
  }
}

/** A single field of a configuration reference as its own reference. */
export const field = <T, K>(source: Volatile<T>, select: (value: T) => K): Volatile<K> => ({ get: () => select(source.get()) })
