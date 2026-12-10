/** Runs the shared backend contract against FakeBackend, and checks the fake's own determinism. */
import { describe, expect, it } from 'vitest'
import { FakeBackend } from '../src/backend/fake.ts'
import { messageUuid } from '../src/backend/ids.ts'
import { describeBackendContract } from './fixtures/backend-contract.ts'
import { specFor } from './fixtures/backend-contract.ts'

describeBackendContract('FakeBackend', () => {
  const backend = new FakeBackend()
  return { backend, script: (key, turns) => { backend.script(key, turns) }, finishTask: (key, id) => { backend.finishTask(key, id) },
    cleanup: () => backend.dispose(0) }
})

describe('FakeBackend replay', () => {
  const replay = async () => {
    const backend = new FakeBackend()
    backend.script('worker-t1', [{ retries: [{ error: 'overloaded', status: 529 }], tasks: [{ id: 'j', afterTurn: true }], text: 'hi' }])
    const handle = await backend.open(specFor(), [], new AbortController().signal)
    await handle.send({ uuid: messageUuid('worker-t1', 'r1'), text: 'go', delivery: 'queue' })
    await handle.whenIdle()
    return backend.events
  }
  it('produces identical events, timestamps included, on every run', async () => {
    expect(await replay()).toEqual(await replay())
  })
  it('stamps tasks with the injected clock', async () => {
    const backend = new FakeBackend({ now: () => new Date('2026-12-10T00:00:00.000Z') })
    backend.script('worker-t1', [{ tasks: [{ id: 'j', afterTurn: true }] }])
    const handle = await backend.open(specFor(), [], new AbortController().signal)
    await handle.send({ uuid: messageUuid('worker-t1', 'r1'), text: 'go', delivery: 'queue' })
    await handle.whenIdle()
    expect(handle.runningTasks()[0]?.startedAt).toBe('2026-12-10T00:00:00.000Z')
  })
  it('gives a turn with no script a successful empty result', async () => {
    const backend = new FakeBackend()
    const handle = await backend.open(specFor(), [], new AbortController().signal)
    await handle.send({ uuid: messageUuid('worker-t1', 'r1'), text: 'go', delivery: 'queue' })
    await handle.whenIdle()
    expect(backend.events.at(-1)).toMatchObject({ type: 'turn-ended', result: { subtype: 'success', isError: false } })
  })
})
