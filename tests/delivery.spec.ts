import { afterEach, expect, it, vi } from 'vitest'
import { FakeBackend } from '../src/backend/fake.ts'
import { messageUuid } from '../src/backend/ids.ts'
import { DELIVERED_LIMIT, SessionDelivery } from '../src/app/delivery.ts'
import { KV } from '../src/kv.ts'
import { MASTER, WORKER, sessionsFixture } from './fixtures/sessions.ts'

const fixtures: ReturnType<typeof sessionsFixture>[] = []
afterEach(() => { for (const fixture of fixtures.splice(0)) fixture.cleanup() })
function fixture() {
  const f = sessionsFixture()
  fixtures.push(f)
  return f
}
const sent = (f: ReturnType<typeof sessionsFixture>, key = WORKER) =>
  f.backend.events.filter(event => event.type === 'consumed' && event.key === key).flatMap(event => event.type === 'consumed' ? event.uuids : [])

it.each(['queue', 'steer'] as const)('delivers %s once however often the request is sent, and maps it onto the backend delivery', async mode => {
  const f = fixture()
  const sessions = f.make()
  const handle = await sessions.ensure(WORKER, '/tmp/work', 'T1', 'worker')
  const send = vi.spyOn(handle, 'send')
  await sessions.prompt(WORKER, 'request', 'hello', mode)
  await sessions.prompt(WORKER, 'request', 'hello', mode)
  await Promise.all([sessions.prompt(WORKER, 'request', 'hello', mode), sessions.prompt(WORKER, 'request', 'hello', mode)])
  await handle.whenIdle()
  await sessions.prompt(WORKER, 'request', 'hello', mode)
  expect(send.mock.calls.map(call => call[0])).toEqual([{ uuid: messageUuid(WORKER, 'request'), text: 'hello', delivery: mode }])
  expect(sent(f)).toEqual([messageUuid(WORKER, 'request')])
  expect(sessions.promptedId(WORKER, 'request')).toBe(messageUuid(WORKER, 'request'))
})

it('hands back, once, what a process was sent and never took before it ended, but not what it took (NEW-5)', async () => {
  const f = fixture()
  const sessions = f.make()
  const handle = await sessions.ensure(WORKER, '/tmp/work', 'T1', 'worker')
  await sessions.prompt(WORKER, 'taken', 'one', 'steer')
  await handle.whenIdle()
  // The next message is written to stdin, but the process ends before a turn takes it.
  vi.spyOn(handle, 'send').mockResolvedValue()
  await sessions.prompt(WORKER, 'written', 'two', 'steer')
  expect(sessions.unconsumed(WORKER)).toEqual([])
  await handle.close({ graceMs: 0 })
  expect(sessions.unconsumed(WORKER)).toEqual([{ requestId: 'written', text: 'two', mode: 'steer' }])
  expect(sessions.unconsumed(WORKER)).toEqual([])
  expect(await sessions.holds(WORKER, 'written')).toBe(false)
  expect(await sessions.holds(WORKER, 'taken')).toBe(true)
})

it('relays again what the main Session\'s process was sent and never took before it ended (NEW-5)', async () => {
  const f = fixture()
  const sessions = f.make()
  sessions.install()
  const handle = await sessions.ensure(MASTER, '/tmp/router', 'main', 'orchestrator')
  vi.spyOn(handle, 'send').mockResolvedValue()
  await sessions.prompt(MASTER, 'candidate:e1', '{"kind":"candidate"}', 'steer')
  await handle.close({ graceMs: 0 })
  expect(f.effects.enqueue).toHaveBeenCalledWith('relay', 'candidate:e1', { text: '{"kind":"candidate"}' })
  sessions.dispose()
})

it('delivers a different request on its own', async () => {
  const f = fixture()
  const sessions = f.make()
  await sessions.ensure(WORKER, '/tmp/work', 'T1', 'worker')
  await sessions.prompt(WORKER, 'a', 'one', 'steer')
  await sessions.prompt(WORKER, 'b', 'two', 'steer')
  expect(await sessions.holds(WORKER, 'a')).toBe(true)
  expect(await sessions.holds(WORKER, 'c')).toBe(false)
  await f.backend.get(WORKER)!.whenIdle()
  expect(sent(f)).toEqual([messageUuid(WORKER, 'a'), messageUuid(WORKER, 'b')])
})

it('remembers consumed uuids across a re-created Sessions with the same store', async () => {
  const f = fixture()
  const first = f.make()
  first.install()
  await first.ensure(WORKER, '/tmp/work', 'T1', 'worker')
  await first.prompt(WORKER, 'request', 'hello', 'queue')
  await f.backend.get(WORKER)!.whenIdle()
  expect(f.store.get(KV.sessions.delivered(WORKER))).toEqual([messageUuid(WORKER, 'request')])
  first.dispose()
  await f.backend.dispose(0)
  // A new host process: a new backend and Sessions over the same database.
  const backend = new FakeBackend()
  const second = f.make({ backend })
  const handle = await second.ensure(WORKER, '/tmp/work', 'T1', 'worker')
  expect(await second.holds(WORKER, 'request')).toBe(true)
  const before = backend.events.length
  await second.prompt(WORKER, 'request', 'hello', 'queue')
  expect(backend.events.slice(before)).toEqual([])
  expect(handle.status()).toBe('idle')
  expect(await second.holds(WORKER, 'other')).toBe(false)
})

it('does not hold a message its process dropped, and delivers it again', async () => {
  const f = fixture()
  const sessions = f.make()
  await sessions.ensure(WORKER, '/tmp/work', 'T1', 'worker')
  const gate = Promise.withResolvers<void>()
  f.backend.script(WORKER, [{ gate: gate.promise, exit: { code: 1 } }])
  await sessions.prompt(WORKER, 'first', 'one', 'queue')
  // The second waits behind the running turn, which the process does not survive.
  await sessions.prompt(WORKER, 'second', 'two', 'queue')
  expect([await sessions.holds(WORKER, 'first'), await sessions.holds(WORKER, 'second')]).toEqual([true, true])
  gate.resolve()
  await vi.waitFor(() => { expect(f.backend.get(WORKER)).toBeUndefined() })
  expect([await sessions.holds(WORKER, 'first'), await sessions.holds(WORKER, 'second')]).toEqual([true, false])
  await sessions.prompt(WORKER, 'second', 'two', 'queue')
  await f.backend.get(WORKER)!.whenIdle()
  expect(sent(f)).toEqual([messageUuid(WORKER, 'first'), messageUuid(WORKER, 'second')])
})

it('does not leave a request held when the write fails', async () => {
  const f = fixture()
  const sessions = f.make()
  const handle = await sessions.ensure(WORKER, '/tmp/work', 'T1', 'worker')
  const original = handle.send.bind(handle)
  let fail = true
  handle.send = async message => { if (fail) { fail = false; throw new Error('pipe closed') } return original(message) }
  await expect(sessions.prompt(WORKER, 'request', 'hello', 'steer')).rejects.toThrow('pipe closed')
  expect(await sessions.holds(WORKER, 'request')).toBe(false)
  await sessions.prompt(WORKER, 'request', 'hello', 'steer')
  expect(await sessions.holds(WORKER, 'request')).toBe(true)
})

it('injects a notice once, recorded without waking the model, and remembers it', async () => {
  const f = fixture()
  const sessions = f.make()
  const master = await sessions.ensure(MASTER, '/tmp/state', 'orchestrator', 'orchestrator')
  await sessions.prompt(MASTER, 'notice:settings', '{"settings_saved":"policy"}', { inject: 'Settings saved' })
  await sessions.prompt(MASTER, 'notice:settings', '{"settings_saved":"policy"}', { inject: 'Settings saved' })
  expect(master.status()).toBe('idle')
  expect(f.backend.events.filter(event => event.type === 'turn-started')).toEqual([])
  expect(f.store.get(KV.sessions.delivered(MASTER))).toEqual([messageUuid(MASTER, 'notice:settings')])
  const transcript = await f.backend.transcript(master.sessionId, 0, 10)
  expect(transcript.map(entry => entry.uuid)).toEqual([messageUuid(MASTER, 'notice:settings')])
})

it('runs authorize before delivery, accepted for a request already held, and stops when cancelled', async () => {
  const f = fixture()
  const sessions = f.make()
  await sessions.ensure(WORKER, '/tmp/work', 'T1', 'worker')
  const calls: string[] = []
  await sessions.prompt(WORKER, 'request', 'hello', 'steer', () => calls.push('authorize'), () => calls.push('accepted'))
  await sessions.prompt(WORKER, 'request', 'hello', 'steer', () => calls.push('authorize'), () => calls.push('accepted'))
  // A request not yet held is authorized again right before it is sent; a held one only once.
  expect(calls).toEqual(['authorize', 'authorize', 'accepted', 'authorize', 'accepted'])
  const refused = f.make()
  await expect(refused.prompt(WORKER, 'other', 'hello', 'steer', () => { throw new Error('not allowed') })).rejects.toThrow('not allowed')
  expect(await refused.holds(WORKER, 'other')).toBe(false)
  f.lifetime.abort()
  await expect(sessions.prompt(WORKER, 'later', 'hello', 'steer')).rejects.toThrow()
})

it('checks authorize again once the session is open, so a request refused meanwhile is not sent', async () => {
  const f = fixture()
  const handle = await f.make().ensure(WORKER, '/tmp/work', 'T1', 'worker')
  const send = vi.spyOn(handle, 'send')
  const delivery = new SessionDelivery(f.backend, { get: () => undefined, set: () => {} })
  const opening = Promise.withResolvers<typeof handle>()
  let allowed = true
  const sending = delivery.send({ key: WORKER, open: () => opening.promise }, 'request', 'hello', 'steer', f.lifetime.signal,
    () => { if (!allowed) throw new Error('The ticket ended') })
  // The ticket ends while its Session (re)starts.
  allowed = false
  opening.resolve(handle)
  await expect(sending).rejects.toThrow('The ticket ended')
  expect(send).not.toHaveBeenCalled()
  expect(delivery.holds(WORKER, 'request')).toBe(false)
  delivery.dispose()
})

it('tells the messages it sent from those someone else wrote into the session', async () => {
  const f = fixture()
  const sessions = f.make()
  const handle = await sessions.ensure(WORKER, '/tmp/work', 'T1', 'worker')
  await sessions.prompt(WORKER, 'request', 'hello', 'steer')
  await handle.send({ uuid: 'typed', text: 'by hand', delivery: 'queue' })
  await handle.whenIdle()
  expect(sent(f)).toEqual([messageUuid(WORKER, 'request'), 'typed'])
  expect(sessions.sentByHost(WORKER, messageUuid(WORKER, 'request'))).toBe(true)
  expect(sessions.sentByHost(WORKER, 'typed')).toBe(false)
  expect(sessions.sentByHost(MASTER, messageUuid(WORKER, 'request'))).toBe(false)
})

it('fails for a session that was never opened', async () => {
  const f = fixture()
  await expect(f.make().prompt(WORKER, 'request', 'hello', 'steer')).rejects.toThrow('not open')
})

it('starts a session again when its process ended, resuming the same Claude session', async () => {
  const f = fixture()
  const sessions = f.make()
  const first = await sessions.ensure(WORKER, '/tmp/work', 'T1', 'worker')
  await first.close({ graceMs: 0 })
  await sessions.prompt(WORKER, 'request', 'hello', 'queue')
  const second = f.backend.get(WORKER)!
  expect(second).not.toBe(first)
  expect(second.sessionId).toBe(first.sessionId)
  expect(f.open).toHaveBeenCalledTimes(2)
})

it('bounds the consumed uuids it keeps, forgetting the oldest first', () => {
  const f = fixture()
  const delivery = new SessionDelivery(f.backend, f.store)
  const uuids = Array.from({ length: DELIVERED_LIMIT + 5 }, (_, index) => messageUuid('worker-x', String(index)))
  f.backend.emit({ type: 'consumed', key: 'worker-x', uuids })
  const kept = f.store.get(KV.sessions.delivered('worker-x'))!
  expect(kept).toHaveLength(DELIVERED_LIMIT)
  expect(kept[0]).toBe(uuids[5])
  expect(delivery.holds('worker-x', '0')).toBe(false)
  expect(delivery.holds('worker-x', String(DELIVERED_LIMIT + 4))).toBe(true)
  delivery.dispose()
})

it('records the Claude session id and the latest usage under their KV families', async () => {
  const f = fixture()
  const sessions = f.make()
  sessions.install()
  const handle = await sessions.ensure(WORKER, '/tmp/work', 'T1', 'worker')
  f.backend.script(WORKER, [{ text: 'done', result: { costUsd: 0.5, modelUsage: { sonnet: { inputTokens: 3 } } } }])
  await sessions.prompt(WORKER, 'request', 'hello', 'queue')
  await handle.whenIdle()
  expect(f.store.get(KV.sessions.claude(WORKER))).toBe(handle.sessionId)
  expect(f.store.get(KV.sessions.usage(WORKER))).toMatchObject({ costUsd: 0.5, modelUsage: { sonnet: { inputTokens: 3 } } })
})
