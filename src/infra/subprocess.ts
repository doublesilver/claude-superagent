/** Own child-process wrapper: abort, timeout, output caps and credential-shaped environment scrubbing for every spawned worker command. */
import { spawn } from 'node:child_process'

/**
 * Names that look like credentials. Same heuristic the earlier host applied so that the host's own secrets
 * (API keys, tokens kept in its environment) never reach a child implicitly.
 */
export const SENSITIVE_ENV_PATTERN = /KEY|PASSWORD|SECRET|TOKEN/i
/** Variables of this product's own configuration; identity of the host must not leak into workers. */
export const OWN_ENV_PREFIX = 'SUPERAGENT_'

/** The ambient environment minus credential-shaped names and `SUPERAGENT_*`; a deliberately passed `env` entry is merged after this scrub and survives. */
export function scrubbedParentEnv(source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [name, value] of Object.entries(source)) {
    if (value !== undefined && !SENSITIVE_ENV_PATTERN.test(name) && !name.toUpperCase().startsWith(OWN_ENV_PREFIX)) env[name] = value
  }
  return env
}

/** What to run. `timeoutMs` and `signal` both end the child by the same ladder: SIGTERM, then SIGKILL after `graceMs`. */
export interface SpawnSpec {
  argv: readonly string[]
  cwd: string
  env?: Readonly<Record<string, string>>
  signal?: AbortSignal
  timeoutMs?: number
  graceMs: number
  /** Every disposition is explicit, as in the earlier host's spawn spec. Output beyond `maxBytes` is dropped and the read reports `lossy`. */
  stdio: { stdin: 'ignore'; stdout: { maxBytes: number }; stderr: { maxBytes: number } }
}
/** Read of collected output starting at a byte offset. */
export interface OutputRead { text: string; nextOffset: number; lossy: boolean }
/** Reader over one captured stream; reads do not consume. */
export interface OutputReader { readFrom(offset: number): OutputRead }
/** How a child ended. `exitCode` is null when a signal ended it. */
export interface Outcome { exitCode: number | null; signal: NodeJS.Signals | null; timedOut?: boolean }
/** A running child: `done` rejects only when the process could not be started. */
export interface SpawnHandle { done: Promise<Outcome>; collected: { stdout?: OutputReader; stderr?: OutputReader }; terminate(): void }
/** The seam the rest of the host depends on, so tests can substitute a fake. */
export interface Subprocess { spawn(spec: SpawnSpec): SpawnHandle }


function capture(max: number): { push(chunk: Buffer): void; reader: OutputReader } {
  const chunks: Buffer[] = []
  let size = 0, lossy = false
  return {
    push(chunk) {
      const room = max - size
      if (room < chunk.length) lossy = true
      if (room > 0) { chunks.push(room < chunk.length ? chunk.subarray(0, room) : chunk); size += Math.min(room, chunk.length) }
    },
    reader: { readFrom: offset => ({ text: Buffer.concat(chunks).subarray(offset).toString('utf8'), nextOffset: size, lossy }) },
  }
}

/** Spawns children with `node:child_process`, each in its own process group so a shell's descendants die with it. */
export class LocalSubprocess implements Subprocess {
  spawn(spec: SpawnSpec): SpawnHandle {
    const { argv, cwd, signal, timeoutMs, graceMs, stdio } = spec
    if (!argv.length) throw new Error('argv must name a command')
    // A pre-aborted spawn must not start the child at all.
    signal?.throwIfAborted()
    const child = spawn(argv[0]!, argv.slice(1), { cwd, env: { ...scrubbedParentEnv(), ...spec.env }, stdio: ['ignore', 'pipe', 'pipe'], detached: true })
    const out = capture(stdio.stdout.maxBytes), err = capture(stdio.stderr.maxBytes)
    child.stdout.on('data', (chunk: Buffer) => { out.push(chunk) })
    child.stderr.on('data', (chunk: Buffer) => { err.push(chunk) })
    let timedOut = false, ended = false
    let escalation: NodeJS.Timeout | undefined
    const kill = (name: NodeJS.Signals): void => {
      if (child.pid === undefined) return
      try { process.kill(-child.pid, name) } catch { /* The group is already gone. */ }
    }
    const terminate = (): void => {
      if (ended || escalation) return
      kill('SIGTERM')
      escalation = setTimeout(() => { kill('SIGKILL') }, graceMs)
    }
    const timer = timeoutMs === undefined ? undefined : setTimeout(() => { timedOut = true; terminate() }, timeoutMs)
    signal?.addEventListener('abort', terminate, { once: true })
    const done = new Promise<Outcome>((resolve, reject) => {
      child.once('error', error => { ended = true; clearTimeout(timer); clearTimeout(escalation); reject(error) })
      // `close` fires after the stdio streams end, so output is complete when `done` resolves.
      child.once('close', (exitCode, exitSignal) => {
        ended = true; clearTimeout(timer); clearTimeout(escalation)
        signal?.removeEventListener('abort', terminate)
        resolve({ exitCode, signal: exitSignal, timedOut })
      })
    })
    return { done, collected: { stdout: out.reader, stderr: err.reader }, terminate }
  }
}
