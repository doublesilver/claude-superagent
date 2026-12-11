import { describe, expect, it } from 'vitest'
import { NO_WAIT_MESSAGE, noWaitRefusal, runsSleep } from '../src/backend/bash-guard.ts'
import { decideBash } from '../src/backend/hook-bash.ts'

const MUST_REFUSE = ['sleep 60; echo done', 'cd x && sleep 5', 'gh pr checks 7 || sleep 30', 'echo a\nsleep 90', 'while true; do sleep 30; done',
  '(sleep 5)', '/bin/sleep 240', 'while sleep 30; do gh pr checks 7; done', 'if sleep 5; then gh pr view 7; fi', '{ sleep 60; }', '! sleep 5',
  'nohup sleep 60', 'exec sleep 60', 'time sleep 60', 'until sleep 1; do :; done', 'command sleep 5', 'env sleep 5', 'echo $(sleep 1)', 'echo `sleep 1`']
const MUST_PASS = ['gh api repos/acme/widgets/pulls', 'echo "sleep"', 'echo sleep', 'grep sleep file', 'sleeper --help', 'sleepwalk', 'command -v sleep', 'echo sleeping']

describe('bash guard', () => {
  it.each(MUST_REFUSE)('refuses %j', command => { expect(runsSleep(command)).toBe(true) })
  it.each(MUST_PASS)('allows %j', command => { expect(runsSleep(command)).toBe(false) })
  it('refuses a long foreground timeout but not a background one', () => {
    expect(noWaitRefusal({ command: 'make', timeout: 40_000 }, 30_000)).toBe(NO_WAIT_MESSAGE)
    expect(noWaitRefusal({ command: 'make', timeout: 40_000, run_in_background: true }, 30_000)).toBeUndefined()
    expect(noWaitRefusal({ command: 'make', timeout: 20_000 }, 30_000)).toBeUndefined()
    expect(noWaitRefusal({ command: 'sleep 1', run_in_background: true }, 30_000)).toBe(NO_WAIT_MESSAGE)
  })
  it('is what the CLI hook uses, so every refused form is refused there for the router and allowed for a worker', () => {
    const router = { capMs: 5000, noWait: true, noWaitMaxMs: 30_000 }
    const worker = { ...router, noWait: false }
    const event = (command: string) => ({ tool_name: 'Bash', tool_input: { command } })
    for (const command of MUST_REFUSE) {
      expect(decideBash(event(command), router).action, command).toBe('deny')
      expect(decideBash(event(command), worker).action, command).toBe('allow')
    }
    for (const command of MUST_PASS) expect(decideBash(event(command), router).action, command).toBe('allow')
  })
})
