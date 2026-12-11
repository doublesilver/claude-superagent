/**
 * The router's no-wait rule for the `Bash` tool, shared by the CLI hook and the SDK hook so the two backends cannot drift:
 * results arrive by themselves as messages, so a command that waits (`sleep`, a long foreground timeout) only holds back new ones.
 */

/** What the model is told when a wait is refused. */
export const NO_WAIT_MESSAGE = 'Reports, follow_up notices, new candidates and a background job\'s end arrive by themselves as messages; end the turn instead of waiting for them (no sleep, no long timeout).'
/** `sleep` at a command position: the start, after ; & | ( { ! ` or a newline, or after a keyword or a command that runs it. */
const SLEEP = /(?:^|[;&|({!`\n]|\b(?:do|then|else|elif|if|while|until|time|exec|nohup|command|env)\s)\s*(?:\S*\/)?sleep\b/

/** Whether the command runs `sleep`; naming it as data (`echo sleep`, `grep sleep f`, `sleepwalk`) does not count. */
export const runsSleep = (command: string): boolean => SLEEP.test(command)

/** The refusal for a Bash call that waits, or undefined when it may run: `sleep` anywhere, or a foreground `timeout` above `maxTimeoutMs`. */
export function noWaitRefusal(input: { command?: unknown; timeout?: unknown; run_in_background?: unknown }, maxTimeoutMs: number): string | undefined {
  if (typeof input.command === 'string' && runsSleep(input.command)) return NO_WAIT_MESSAGE
  if (input.run_in_background !== true && typeof input.timeout === 'number' && input.timeout > maxTimeoutMs) return NO_WAIT_MESSAGE
  return undefined
}
