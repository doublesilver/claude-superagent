import { afterEach, expect, it, vi } from 'vitest'
import type { BackendEvent } from '../src/backend/types.ts'
import { BudgetHold, RetryHealth } from '../src/app/retry-health.ts'
import { Later } from '../src/app/effects.ts'
import { WORKER, sessionsFixture } from './fixtures/sessions.ts'

const epoch = Date.parse('2026-09-21T08:00:00Z')
let tick = 0
const clock = () => new Date(epoch + 1000 * tick++)
const retry = (key: string, attempt: number, error = 'rate_limit'): BackendEvent => ({ type: 'api-retry', key, attempt, maxRetries: 10, error, status: 429, delayMs: 1000 })
const at = (seconds: number) => new Date(epoch + 1000 * seconds).toISOString()
const fixtures: ReturnType<typeof sessionsFixture>[] = []
afterEach(() => { tick = 0; for (const fixture of fixtures.splice(0)) fixture.cleanup() })

it('projects api-retry events without exposing the error text', () => {
  const health = new RetryHealth(clock)
  health.observe(retry('worker-a', 1))
  expect(health.get('worker-a')).toEqual({ sessionId: 'worker-a', provider: 'anthropic', reason: 'rate_limit', attempts: 1, since: at(0), lastAt: at(0) })
  health.observe(retry('worker-a', 4, 'overloaded'))
  expect(health.get('worker-a')).toEqual({ sessionId: 'worker-a', provider: 'anthropic', reason: 'overloaded', attempts: 4, since: at(0), lastAt: at(1) })
  health.observe(retry('worker-b', 1, '{"error":"Authorization: Bearer secret"}'))
  expect(health.get('worker-b')?.reason).toBe('unknown')
  expect(JSON.stringify(health.list())).not.toMatch(/secret|Bearer/)
})

it('ignores a repeated, older or malformed attempt', () => {
  const health = new RetryHealth(clock)
  health.observe(retry('worker', 3))
  for (const attempt of [3, 2, 0, -1, 1.5, NaN]) health.observe(retry('worker', attempt))
  expect(health.get('worker')).toMatchObject({ attempts: 3, since: at(0), lastAt: at(0) })
  expect(new RetryHealth(clock).list()).toEqual([])
  const fresh = new RetryHealth(clock)
  fresh.observe(retry('worker', NaN))
  expect(fresh.list()).toEqual([])
})

it.each<BackendEvent>([
  { type: 'assistant-text', key: 'worker', text: 'back' },
  { type: 'turn-started', key: 'worker' },
  { type: 'turn-ended', key: 'worker', result: { subtype: 'success', isError: false, costUsd: 0, modelUsage: {}, numTurns: 1, consumed: [], permissionDenials: 0 } },
  { type: 'exited', key: 'worker', code: 0, signal: null },
])('clears the wait at $type, and a later chain starts fresh', end => {
  const health = new RetryHealth(clock)
  health.observe(retry('worker', 2)); health.observe(retry('other', 1))
  health.observe(end)
  expect(health.get('worker')).toBeUndefined()
  expect(health.get('other')).toBeDefined()
  health.observe(retry('worker', 1))
  expect(health.get('worker')).toMatchObject({ attempts: 1, since: at(2) })
})

it('ignores events that say nothing about retries', () => {
  const health = new RetryHealth(clock)
  health.observe(retry('worker', 1))
  health.observe({ type: 'consumed', key: 'worker', uuids: ['x'] })
  health.observe({ type: 'task', key: 'worker', taskId: 't', status: 'started' })
  expect(health.get('worker')).toBeDefined()
})

it('exposes detached values only, and clears on request', () => {
  const health = new RetryHealth(clock)
  health.observe(retry('worker', 1))
  health.get('worker')!.attempts = 99
  health.list()[0]!.attempts = 99
  expect(health.get('worker')?.attempts).toBe(1)
  health.clear('worker')
  expect(health.list()).toEqual([])
})

it('feeds Sessions from backend events: the models health entry and the session status follow a scripted retry', async () => {
  const f = sessionsFixture()
  fixtures.push(f)
  const sessions = f.make()
  sessions.install()
  const handle = await sessions.ensure(WORKER, '/tmp/work', 'T1', 'worker')
  const gate = Promise.withResolvers<void>()
  f.backend.script(WORKER, [{ gate: gate.promise, retries: [{ error: 'rate_limit', status: 429 }, { error: 'rate_limit', status: 429 }], text: 'ok' }])
  await sessions.prompt(WORKER, 'request', 'hello', 'queue')
  expect(sessions.modelRetry(WORKER)).toMatchObject({ model_retry: { sessionId: WORKER, reason: 'rate_limit', attempts: 2 } })
  expect(sessions.modelRetry(undefined)).toEqual({})
  expect(f.health.set).toHaveBeenLastCalledWith(expect.objectContaining({ state: 'error', detail: expect.stringContaining(`${WORKER}: the model API is failing (rate_limit); retried 2 times`) }))
  gate.resolve()
  await handle.whenIdle()
  expect(sessions.modelRetry(WORKER)).toEqual({})
  expect(f.health.set).toHaveBeenLastCalledWith({ state: 'ready', detail: 'No managed session is waiting on a model API retry' })
  sessions.dispose()
  f.backend.emit(retry(WORKER, 1))
  expect(sessions.modelRetry(WORKER)).toEqual({})
})

it('holds relays and session starts while the usage limit is reached, shows when it resets, and wakes the main Session after', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  vi.setSystemTime(epoch)
  try {
    const f = sessionsFixture()
    fixtures.push(f)
    const sessions = f.make()
    sessions.install()
    await sessions.ensure(WORKER, '/tmp/work', 'T1', 'worker')
    const resetsAt = new Date(epoch + 3_600_000).toISOString()
    f.backend.script(WORKER, [{ exit: { code: 143, signal: null, error: { class: 'budget-hold', code: 'usage_limit', message: `usage limit reached until ${resetsAt}`, resetsAt } } }])
    await sessions.prompt(WORKER, 'request', 'hello', 'queue')
    await vi.advanceTimersByTimeAsync(0)
    expect(sessions.hold.active()).toBe(true)
    expect(f.health.set).toHaveBeenLastCalledWith(expect.objectContaining({ state: 'error', detail: expect.stringContaining(resetsAt) }))
    const relayLimit = f.effects.handle.mock.calls.find(call => call[0] === 'relay')![2].limit as () => number
    expect(relayLimit()).toBe(0)
    // No message starts a process meanwhile, which would only hit the limit again.
    await expect(sessions.prompt(WORKER, 'again', 'hello', 'queue')).rejects.toBeInstanceOf(Later)
    expect(f.open).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(3_600_000 - 1)
    expect(sessions.hold.active()).toBe(true)
    expect(f.effects.enqueue).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(sessions.hold.active()).toBe(false)
    expect(relayLimit()).toBe(1)
    expect(f.health.set).toHaveBeenLastCalledWith({ state: 'ready', detail: 'No managed session is waiting on a model API retry' })
    expect(f.effects.enqueue).toHaveBeenCalledWith('relay', `usage-limit-reset:${resetsAt}`, { text: expect.stringContaining('usage limit') })
  } finally { vi.useRealTimers() }
})

it('keeps a usage limit hold across a host restart until it resets, and forgets one that ended while the host was down (NEW-4)', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  vi.setSystemTime(epoch)
  try {
    const f = sessionsFixture()
    fixtures.push(f)
    const before = f.make()
    before.install()
    const resetsAt = at(3600)
    before.hold.start(resetsAt)
    before.dispose()
    // A new host on the same state directory.
    const after = f.make()
    after.install()
    expect(after.hold.active()).toBe(true)
    expect(after.hold.endsAt()).toBe(resetsAt)
    await expect(after.prompt(WORKER, 'request', 'hello', 'queue')).rejects.toBeInstanceOf(Later)
    await vi.advanceTimersByTimeAsync(3_600_000)
    expect(after.hold.active()).toBe(false)
    after.dispose()
    const later = f.make()
    later.install()
    expect(later.hold.active()).toBe(false)
    later.hold.start(at(7200))
    later.dispose()
    vi.setSystemTime(epoch + 7_300_000)
    const restarted = f.make()
    restarted.install()
    expect(restarted.hold.active()).toBe(false)
    restarted.dispose()
  } finally { vi.useRealTimers() }
})

it('extends a hold to a later reset, keeps the earlier end otherwise, and holds at least a minute for a reset already past', () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  vi.setSystemTime(epoch)
  try {
    const hold = new BudgetHold()
    const ended: (string | undefined)[] = []
    hold.onChange(end => { ended.push(end) })
    hold.start(at(600))
    hold.start(at(300))
    expect(hold.endsAt()).toBe(at(600))
    hold.start(at(900))
    expect(hold.endsAt()).toBe(at(900))
    vi.advanceTimersByTime(900_000)
    expect(hold.active()).toBe(false)
    expect(ended).toEqual([undefined, undefined, at(900)])
    hold.start(at(-60))
    expect(hold.endsAt()).toBe(at(960))
    hold.start('not a time')
    expect(hold.endsAt()).toBe(at(900 + 15 * 60))
    hold.dispose()
  } finally { vi.useRealTimers() }
})
