/**
 * A worker's background work on Claude: the tasks (shell jobs and subagents) its session reports through `runningTasks()`.
 * They keep the worker busy after its turn ended, and they stop with its Assignment.
 */
import type { ClaudeBackend, SessionHandle, TaskInfo } from '../backend/types.ts'

/** How long a close of a session waits for its process to end. */
const CLOSE_GRACE_MS = 5_000
/** How long a stop of tasks may take; it can hold up a shutdown or a launch, so it is bounded. */
const STOP_LIMIT_MS = 10_000

/** `work`, or false once `signal` aborts or `ms` pass first. */
export function until<T>(work: Promise<T>, signal?: AbortSignal, ms?: number): Promise<T | false> {
  if (signal?.aborted) return Promise.resolve(false)
  let stop!: () => void
  const stopped = new Promise<false>(resolve => { stop = () => { resolve(false) } })
  signal?.addEventListener('abort', stop, { once: true })
  const timer = ms === undefined ? undefined : setTimeout(stop, ms)
  timer?.unref?.()
  return Promise.race([work, stopped]).finally(() => { signal?.removeEventListener('abort', stop); clearTimeout(timer) })
}

/** A task by its id and the first line of its description. */
const named = (task: TaskInfo): string => { const line = task.description?.split('\n')[0]?.trim(); return line ? `${task.id} (${line})` : task.id }
/** The tasks the session runs, but those in `except`, such as the ones left to a person, with their names. */
export const runningTasks = (handle: Pick<SessionHandle, 'runningTasks'>, except?: ReadonlySet<string>): { id: string; name: string; kind?: string }[] =>
  handle.runningTasks().filter(task => !except?.has(task.id)).map(task => ({ id: task.id, name: named(task), ...task.kind ? { kind: task.kind } : {} }))

/**
 * Wait until no task the session runs, but those in `except`, with the worker idle. A task's end wakes the worker with its
 * result, which ends this look: the turn it starts ends with an idle of its own, which looks afresh.
 * @returns true once all of it ended with the worker idle; false when the worker runs again or its session closed, or when
 * `signal` aborts first, as when the host stops or the look's time is up.
 */
export function untilQuiet(backend: Pick<ClaudeBackend, 'on'>, handle: SessionHandle, signal: AbortSignal, except?: ReadonlySet<string>): Promise<boolean> {
  return new Promise(resolve => {
    let off = () => {}
    const done = (value: boolean) => { off(); signal.removeEventListener('abort', aborted); resolve(value) }
    const aborted = () => { done(false) }
    const look = () => {
      if (signal.aborted || handle.status() !== 'idle') done(false)
      else if (!runningTasks(handle, except).length) done(true)
    }
    // Only a task's end, a new turn or an exit changes what a look finds; a task that starts does not.
    off = backend.on(event => {
      if (event.key === handle.key && (event.type === 'turn-started' || event.type === 'exited' || (event.type === 'task' && event.status !== 'started'))) look()
    })
    signal.addEventListener('abort', aborted, { once: true })
    look()
  })
}

/**
 * Stop `tasks` of the session, one by one. When the backend cannot stop one task and `close` is set, the session closes, which
 * ends them all; a later delivery resumes it.
 * @returns `stopped` when every task stopped by itself, `closed` when the session was closed, `kept` when some stayed running.
 */
export async function stopTasks(handle: SessionHandle, tasks: readonly { id: string }[], close: boolean): Promise<'stopped' | 'closed' | 'kept'> {
  let unsupported = false
  for (const task of tasks) if (!await handle.stopTask(task.id).catch(() => false)) unsupported = true
  if (!unsupported) return 'stopped'
  if (!close) return 'kept'
  await until(handle.close({ graceMs: CLOSE_GRACE_MS }), undefined, STOP_LIMIT_MS)
  return 'closed'
}

/** Stop what a worker runs in the background once its Assignment ends: its tasks, but those in `except` (see `stopTasks`). */
export async function stopBackground(handle: SessionHandle, except?: ReadonlySet<string>): Promise<void> {
  const tasks = runningTasks(handle, except)
  if (tasks.length) await stopTasks(handle, tasks, true)
}
