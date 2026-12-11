/** A worker's background work on Claude: waiting for its tasks, and stopping them. */
import { expect, it, vi } from 'vitest'
import { FakeBackend } from '../src/backend/fake.ts'
import { WORKER_PROFILE } from '../src/backend/profiles.ts'
import type { SessionHandle } from '../src/backend/types.ts'
import { runningTasks, stopBackground, stopTasks, untilQuiet } from '../src/executor/background.ts'

const KEY = 'worker-t1'
/** A backend with an open worker session whose first turn started tasks `job` (a shell job) and `agent` (a subagent) and ended. */
async function setup(tasks: { id: string; kind?: string }[] = [{ id: 'job', kind: 'local_bash' }]) {
  const backend = new FakeBackend()
  const handle = await backend.open({ key: KEY, role: 'worker', cwd: '/tmp', title: KEY, model: 'sonnet', systemPrompt: { mode: 'append', text: '', revision: 1 },
    skillsDir: '/tmp', env: {}, profile: WORKER_PROFILE }, [], new AbortController().signal)
  backend.script(KEY, [{ text: 'started', tasks: tasks.map(task => ({ ...task, afterTurn: true, description: `run ${task.id}\nmore` })) }])
  await handle.send({ uuid: 'u1', text: 'go', delivery: 'queue' })
  await handle.whenIdle()
  return { backend, handle }
}
const flush = () => new Promise(resolve => setTimeout(resolve, 0))

it('is quiet once the last task ends with the worker idle', async () => {
  const { backend, handle } = await setup()
  const quiet = untilQuiet(backend, handle, new AbortController().signal)
  await flush()
  backend.finishTask(KEY, 'job')
  expect(await quiet).toBe(true)
})

it('is not quiet when the worker runs again, whose own idle looks afresh', async () => {
  const { backend, handle } = await setup()
  const quiet = untilQuiet(backend, handle, new AbortController().signal)
  backend.script(KEY, [{ text: 'woken' }])
  await handle.send({ uuid: 'u2', text: 'again', delivery: 'queue' })
  expect(await quiet).toBe(false)
})

it('stops waiting once the host stops', async () => {
  const { backend, handle } = await setup()
  const stop = new AbortController()
  const quiet = untilQuiet(backend, handle, stop.signal)
  stop.abort()
  expect(await quiet).toBe(false)
})

it('looks only when a task ends, not when one starts or at other events', async () => {
  const { backend, handle } = await setup()
  const spy = vi.spyOn(handle, 'runningTasks')
  const quiet = untilQuiet(backend, handle, new AbortController().signal)
  const looked = spy.mock.calls.length
  backend.emit({ type: 'assistant-text', key: KEY, text: 'noise' })
  backend.emit({ type: 'task', key: KEY, taskId: 'x', status: 'started' })
  expect(spy.mock.calls.length).toBe(looked)
  backend.finishTask(KEY, 'job')
  expect(await quiet).toBe(true)
})

it('names tasks by id and the first line of their description, and leaves out the excepted ones', async () => {
  const { handle } = await setup([{ id: 'a', kind: 'local_bash' }, { id: 'b', kind: 'local_agent' }])
  expect(runningTasks(handle).map(task => task.name)).toEqual(['a (run a)', 'b (run b)'])
  expect(runningTasks(handle, new Set(['a'])).map(task => task.id)).toEqual(['b'])
})

it('stops each task by itself where the backend can, keeping the session', async () => {
  const { handle } = await setup([{ id: 'a' }, { id: 'b' }])
  await stopBackground(handle)
  expect(handle.runningTasks()).toEqual([])
  expect(handle.status()).toBe('idle')
})

it('closes the session when the backend cannot stop one task, which ends them all', async () => {
  const { handle } = await setup([{ id: 'a' }, { id: 'b' }])
  vi.spyOn(handle, 'stopTask').mockResolvedValue(false)
  expect(await stopTasks(handle, runningTasks(handle), true)).toBe('closed')
  expect(handle.status()).toBe('closed')
})

it('keeps the session when told not to close, as at a handoff', async () => {
  const { handle } = await setup([{ id: 'a' }])
  vi.spyOn(handle, 'stopTask').mockResolvedValue(false)
  expect(await stopTasks(handle, runningTasks(handle), false)).toBe('kept')
  expect(handle.status()).toBe('idle')
})

it('gives up a close that does not end within 10 seconds', async () => {
  const { handle } = await setup([{ id: 'a' }])
  vi.spyOn(handle, 'stopTask').mockResolvedValue(false)
  vi.spyOn(handle as SessionHandle, 'close').mockReturnValue(new Promise(() => {}))
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    let stopped = false
    const stopping = stopBackground(handle).then(() => { stopped = true })
    await vi.advanceTimersByTimeAsync(9_999)
    expect(stopped).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await stopping
  } finally { vi.useRealTimers() }
})
