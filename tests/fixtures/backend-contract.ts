/** Reusable behavioural suite every `ClaudeBackend` implementation must pass; each implementation supplies a harness. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { messageUuid, sessionUuid } from '../../src/backend/ids.ts'
import { ROUTER_PROFILE, WORKER_PROFILE } from '../../src/backend/profiles.ts'
import type { TurnScript } from '../../src/backend/fake.ts'
import type { BackendEvent, ClaudeBackend, OutboundMessage, SessionSpec } from '../../src/backend/types.ts'
import { deferred } from './async.ts'

/** A backend under test plus the means to script what its model does. */
export interface BackendHarness {
  backend: ClaudeBackend
  /** Queues what the next turns of a session do; the implementation maps it onto its own transport. */
  script(key: string, turns: TurnScript[]): void
  /** Ends a task started with `afterTurn`; a process-backed harness resolves once the backend has seen the task end. */
  finishTask(key: string, taskId: string): void | Promise<void>
  cleanup(): Promise<void>
}
const KEY = 'worker-t1'
export const specFor = (key = KEY): SessionSpec => ({ key, role: 'worker', cwd: '/tmp/work', title: key, model: 'sonnet',
  systemPrompt: { mode: 'append', text: 'p', revision: 1 }, skillsDir: '/tmp/skills', env: {}, profile: key.startsWith('orchestrator') ? ROUTER_PROFILE : WORKER_PROFILE })
const message = (id: string, delivery: OutboundMessage['delivery'] = 'queue'): OutboundMessage => ({ uuid: messageUuid(KEY, id), text: `text ${id}`, delivery })
const types = (events: BackendEvent[]) => events.map(event => event.type)

/** Registers the backend contract tests for the implementation `factory` builds. */
export function describeBackendContract(name: string, factory: () => BackendHarness | Promise<BackendHarness>): void {
  describe(`ClaudeBackend contract: ${name}`, () => {
    let harness: BackendHarness
    let backend: ClaudeBackend
    let events: BackendEvent[]
    const open = (key = KEY) => backend.open(specFor(key), [], new AbortController().signal)
    beforeEach(async () => {
      harness = await factory()
      backend = harness.backend
      events = []
      backend.on(event => { events.push(event) })
    })
    afterEach(async () => { await harness.cleanup() })

    it('opens a session with a deterministic id, announces it and finds it again', async () => {
      const handle = await open()
      expect(handle.sessionId).toBe(sessionUuid(KEY))
      expect(handle.status()).toBe('idle')
      expect(backend.get(KEY)).toBe(handle)
      expect(await backend.exists(handle.sessionId)).toBe(true)
      expect(events[0]).toMatchObject({ type: 'started', key: KEY, sessionId: handle.sessionId })
    })
    it('reports a session it never opened as unknown', async () => {
      expect(backend.get('worker-nope')).toBeUndefined()
      expect(await backend.exists(sessionUuid('worker-nope'))).toBe(false)
    })
    it('runs one turn per idle message and reports the uuids it consumed', async () => {
      harness.script(KEY, [{ text: 'done' }])
      const handle = await open()
      const sent = message('a')
      await handle.send(sent)
      await handle.whenIdle()
      expect(types(events)).toEqual(['started', 'turn-started', 'consumed', 'assistant-text', 'turn-ended'])
      expect(events.find(event => event.type === 'consumed')).toMatchObject({ uuids: [sent.uuid] })
      const ended = events.at(-1)
      expect(ended).toMatchObject({ type: 'turn-ended', result: { subtype: 'success', isError: false, text: 'done', consumed: [sent.uuid] } })
      expect(handle.lastAssistantText()).toBe('done')
      expect(handle.status()).toBe('idle')
    })
    it('folds a steer into the running turn and starts a new turn for a queued message', async () => {
      const gate = deferred()
      harness.script(KEY, [{ gate: gate.promise, text: 'one' }, { text: 'two' }])
      const handle = await open()
      const first = message('first'), steered = message('steer', 'steer'), queued = message('queue', 'queue')
      await handle.send(first)
      await handle.send(steered)
      await handle.send(queued)
      expect(handle.status()).toBe('running')
      gate.resolve()
      await handle.whenIdle()
      const results = events.flatMap(event => event.type === 'turn-ended' ? [event.result.consumed] : [])
      expect(results).toEqual([[first.uuid, steered.uuid], [queued.uuid]])
    })
    it('records an inject without starting a turn', async () => {
      const handle = await open()
      await handle.send(message('note', { inject: 'note' }))
      expect(types(events)).not.toContain('turn-started')
      expect(handle.status()).toBe('idle')
    })
    it('tracks tasks that end with the turn and tasks that outlive it', async () => {
      harness.script(KEY, [{ tasks: [{ id: 'bg1', description: 'sleep' }, { id: 'bg2', afterTurn: true }], text: 'x' }])
      const handle = await open()
      await handle.send(message('a'))
      await handle.whenIdle()
      const tasks = events.flatMap(event => event.type === 'task' ? [`${event.taskId}:${event.status}`] : [])
      expect(tasks).toEqual(['bg1:started', 'bg2:started', 'bg1:completed'])
      expect(handle.runningTasks().map(task => task.id)).toEqual(['bg2'])
      await harness.finishTask(KEY, 'bg2')
      expect(handle.runningTasks()).toEqual([])
      expect(events.at(-1)).toMatchObject({ type: 'task', taskId: 'bg2', status: 'completed' })
    })
    it('stops a running task, and answers false for an unknown one', async () => {
      harness.script(KEY, [{ tasks: [{ id: 'bg', afterTurn: true }] }])
      const handle = await open()
      await handle.send(message('a'))
      await handle.whenIdle()
      expect(await handle.stopTask('bg')).toBe(true)
      expect(await handle.stopTask('missing')).toBe(false)
      expect(handle.runningTasks()).toEqual([])
    })
    it('passes api retries through before the result', async () => {
      harness.script(KEY, [{ retries: [{ error: 'rate_limit', status: 429 }, { error: 'overloaded', status: 529 }], text: 'ok' }])
      const handle = await open()
      await handle.send(message('a'))
      await handle.whenIdle()
      const retries = events.flatMap(event => event.type === 'api-retry' ? [[event.attempt, event.error, event.status]] : [])
      expect(retries).toEqual([[1, 'rate_limit', 429], [2, 'overloaded', 529]])
      expect(types(events).indexOf('api-retry')).toBeLessThan(types(events).indexOf('turn-ended'))
    })
    it('ends only the current turn on interrupt and keeps the session usable', async () => {
      const gate = deferred()
      harness.script(KEY, [{ gate: gate.promise, text: 'never' }, { text: 'again' }])
      const handle = await open()
      await handle.send(message('a'))
      await handle.interrupt()
      await handle.whenIdle()
      expect(handle.status()).toBe('idle')
      await handle.send(message('b'))
      await handle.whenIdle()
      expect(handle.lastAssistantText()).toBe('again')
      gate.resolve()
    })
    it('marks the result of a turn the host interrupted, and only that turn (E-1)', async () => {
      const gate = deferred()
      harness.script(KEY, [{ gate: gate.promise, text: 'never' }, { text: 'again' }])
      const handle = await open()
      await handle.send(message('a'))
      await handle.interrupt()
      await handle.whenIdle()
      await handle.send(message('b'))
      await handle.whenIdle()
      const results = events.flatMap(event => event.type === 'turn-ended' ? [event.result] : [])
      expect(results).toHaveLength(2)
      expect(results[0]).toMatchObject({ interrupted: true })
      expect(results[1]).not.toHaveProperty('interrupted')
      gate.resolve()
    })
    it('reports an abnormal exit as a classified error, closes the session and refuses further sends', async () => {
      harness.script(KEY, [{ exit: { code: 1 } }])
      const handle = await open()
      await handle.send(message('a'))
      await expect(handle.whenIdle()).rejects.toThrow()
      expect(events.at(-1)).toMatchObject({ type: 'exited', code: 1, error: { class: 'transient' } })
      expect(types(events)).not.toContain('turn-ended')
      expect(handle.status()).toBe('closed')
      expect(backend.get(KEY)).toBeUndefined()
      await expect(handle.send(message('b'))).rejects.toThrow()
    })
    it('treats a missing executable as a permanent failure', async () => {
      harness.script(KEY, [{ exit: { code: null, spawnError: 'ENOENT' } }])
      const handle = await open()
      await handle.send(message('a'))
      await expect(handle.whenIdle()).rejects.toThrow()
      expect(events.at(-1)).toMatchObject({ type: 'exited', error: { class: 'permanent', code: 'ENOENT' } })
    })
    it('closes on request, stopping its tasks, and resumes the same session id on reopen', async () => {
      harness.script(KEY, [{ tasks: [{ id: 'bg', afterTurn: true }] }])
      const handle = await open()
      await handle.send(message('a'))
      await handle.whenIdle()
      await handle.close({ graceMs: 0 })
      expect(handle.status()).toBe('closed')
      expect(events.flatMap(event => event.type === 'task' ? [event.status] : [])).toEqual(['started', 'stopped'])
      expect(events.at(-1)).toMatchObject({ type: 'exited', key: KEY })
      expect(backend.get(KEY)).toBeUndefined()
      const again = await open()
      expect(again.sessionId).toBe(handle.sessionId)
      expect(again.status()).toBe('idle')
    })
    it('leaves an open session alone on discard, and opens a discarded one again under the same id (R3-3)', async () => {
      const handle = await open()
      await handle.send(message('a'))
      await handle.whenIdle()
      await backend.discard(KEY)
      expect(handle.status()).toBe('idle')
      await handle.close({ graceMs: 0 })
      await backend.discard(KEY)
      await backend.discard('worker-never-opened')
      const again = await open()
      expect(again.sessionId).toBe(handle.sessionId)
      expect(again.status()).toBe('idle')
    })
    it('ties the open signal to the start: aborted before, it closes the session; aborted after, it leaves the session to its owner', async () => {
      const aborted = new AbortController()
      aborted.abort()
      await backend.open(specFor('worker-gone'), [], aborted.signal).then(handle => { expect(handle.status()).toBe('closed') }, () => {})
      expect(backend.get('worker-gone')?.status() ?? 'closed').toBe('closed')
      const controller = new AbortController()
      const handle = await backend.open(specFor(), [], controller.signal)
      controller.abort()
      await Promise.resolve()
      expect(handle.status()).toBe('idle')
    })
    it('rejects whenIdle on abort', async () => {
      const gate = deferred()
      harness.script(KEY, [{ gate: gate.promise }])
      const handle = await open()
      await handle.send(message('a'))
      const controller = new AbortController()
      const waiting = handle.whenIdle(controller.signal)
      controller.abort(new Error('stop waiting'))
      await expect(waiting).rejects.toThrow('stop waiting')
      gate.resolve()
    })
    it('serves the transcript in order with offset and limit', async () => {
      harness.script(KEY, [{ text: 'answer' }])
      const handle = await open()
      await handle.send(message('a'))
      await handle.whenIdle()
      const all = await backend.transcript(handle.sessionId, 0, 10)
      expect(all.map(entry => [entry.role, entry.text])).toEqual([['user', 'text a'], ['assistant', 'answer']])
      expect((await backend.transcript(handle.sessionId, 1, 1)).map(entry => entry.text)).toEqual(['answer'])
    })
    it('lists models and stops notifying an unsubscribed listener', async () => {
      expect((await backend.models()).length).toBeGreaterThan(0)
      const seen: BackendEvent[] = []
      const off = backend.on(event => { seen.push(event) })
      await open('worker-a')
      off()
      await open('worker-b')
      expect(seen.map(event => event.key)).toEqual(['worker-a'])
    })
    it('closes every session on dispose', async () => {
      const handle = await open()
      await backend.dispose(0)
      expect(handle.status()).toBe('closed')
    })
  })
}
