/**
 * PreToolUse hook for the `Bash` tool, run by `claude` as a command hook from the session's `--settings` file (W0 #2).
 * It clamps the foreground `timeout` to the profile cap, because `BASH_MAX_TIMEOUT_MS` cannot go below ten minutes; for the router
 * (`--no-wait`) it also refuses `sleep` and long timeouts. Self-contained on purpose: it starts once per Bash call.
 * Arguments: `--cap-ms <n>`, and for the router `--no-wait --no-wait-max-ms <n>`.
 */
import { pathToFileURL } from 'node:url'

/** The hook limits. */
export interface HookOptions {
  capMs: number
  /** Refuse `sleep` and a `timeout` above `noWaitMaxMs`. */
  noWait: boolean
  noWaitMaxMs: number
}
/** What the hook answers: nothing to change, a refusal, or the (possibly clamped) input. */
export type HookDecision =
  | { action: 'pass' }
  | { action: 'deny'; reason: string }
  | { action: 'allow'; input: Record<string, unknown> }

const SLEEP = /(?:^|[;&|(`]|\$\()\s*sleep(?:\s|$)/
/** Decides for one PreToolUse event (the JSON `claude` writes to the hook's stdin). */
export function decideBash(event: unknown, options: HookOptions): HookDecision {
  const body = event && typeof event === 'object' ? event as Record<string, unknown> : {}
  if (body.tool_name !== 'Bash') return { action: 'pass' }
  const input = body.tool_input && typeof body.tool_input === 'object' ? { ...body.tool_input as Record<string, unknown> } : {}
  const timeout = typeof input.timeout === 'number' ? input.timeout : undefined
  if (options.noWait) {
    if (typeof input.command === 'string' && SLEEP.test(input.command)) return { action: 'deny', reason: 'sleep is not allowed here: a long wait would hold back new messages. Check again on a later turn instead.' }
    if (timeout !== undefined && timeout > options.noWaitMaxMs) return { action: 'deny', reason: `timeout above ${options.noWaitMaxMs} ms is not allowed here: do not wait on long commands.` }
  }
  if (timeout === undefined || timeout > options.capMs) input.timeout = options.capMs
  return { action: 'allow', input }
}
/** The JSON `claude` expects on stdout for a decision; undefined means print nothing. */
export function hookOutput(decision: HookDecision): Record<string, unknown> | undefined {
  if (decision.action === 'pass') return undefined
  const base = { hookEventName: 'PreToolUse' }
  return { hookSpecificOutput: decision.action === 'deny'
    ? { ...base, permissionDecision: 'deny', permissionDecisionReason: decision.reason }
    : { ...base, permissionDecision: 'allow', updatedInput: decision.input } }
}
/** Reads `--cap-ms`, `--no-wait` and `--no-wait-max-ms` from the hook's command line. */
export function parseHookArgs(argv: readonly string[]): HookOptions {
  const number = (flag: string, fallback: number): number => {
    const value = Number(argv[argv.indexOf(flag) + 1])
    return argv.includes(flag) && Number.isFinite(value) && value > 0 ? value : fallback
  }
  return { capMs: number('--cap-ms', 5000), noWait: argv.includes('--no-wait'), noWaitMaxMs: number('--no-wait-max-ms', 30_000) }
}
async function main(): Promise<void> {
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer)
  let event: unknown
  try { event = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { event = undefined }
  const output = hookOutput(decideBash(event, parseHookArgs(process.argv.slice(2))))
  if (output) process.stdout.write(`${JSON.stringify(output)}\n`)
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) void main()
