/** The Claude Executor on a FakeBackend: background work and slots (docs/003-execution.md), and transient retries. */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { FakeBackend } from '../src/backend/fake.ts'
import { messageUuid } from '../src/backend/ids.ts'
import { WORKER_PROFILE } from '../src/backend/profiles.ts'
import type { Assignment, Ticket, TicketInput } from '../src/core/index.ts'
import { Later } from '../src/app/effects.ts'
import { BudgetHold } from '../src/app/retry-health.ts'
import { KV } from '../src/kv.ts'
import { ClaudeExecutor, workerSessionId } from '../src/executor/claude.ts'

const DIRECTORY = mkdtempSync(join(tmpdir(), 'executor-'))
const MIN = 60_000
const AT = '2026-01-01T00:00:00.000Z'

const ticketOf = (id: string, over: Partial<Ticket> = {}, assignment: Partial<Assignment> = {}): Ticket => ({
  id, title: `Ticket ${id}`, decisionId: 'd', mandate: { strength: 'explicit', basis: {} } as Ticket['mandate'], channels: [], assignments: [
    { id: `a-${id}`, state: 'running', createdAt: AT, startedAt: AT, ...assignment }], inputs: [], undelivered: [], createdAt: AT, updatedAt: AT,
  origin: { triggerId: `tr-${id}`, triggerIds: [`tr-${id}`] }, execution: { name: id, directory: DIRECTORY, assignment: '' }, ...over }) as Ticket

/** An Executor on a FakeBackend, with a stub Store and Engine that record what it reports. */
function setup(max = 3) {
  const backend = new FakeBackend()
  const tickets = new Map<string, Ticket>()
  const handlers = new Map<string, (payload: never) => Promise<void>>()
  const limits = new Map<string, () => number>()
  const prompts: { session: string; request: string; mode: unknown }[] = []
  let failures: Error[] = []
  const engine = {
    assignmentStarted: vi.fn(),
    inputsDelivered: vi.fn((ticketId: string, _assignmentId: string, ids: string[]) => { const ticket = tickets.get(ticketId)!; ticket.undelivered = ticket.undelivered.filter(id => !ids.includes(id)) }), inputsRead: vi.fn(), turnEnded: vi.fn(), deliveryFailed: vi.fn(), assignmentInterrupted: vi.fn(),
    report: vi.fn((ticketId: string, report: { state: string; summary: string }) => {
      const ticket = tickets.get(ticketId)!
      const assignment = ticket.assignments.at(-1)!
      assignment.report = { ...report, at: new Date().toISOString() } as Assignment['report']
      return ticket
    }),
  }
  const ensure = (id: string) => backend.open({ key: id, role: 'worker', cwd: DIRECTORY, title: id, model: 'sonnet',
    systemPrompt: { mode: 'append', text: '', revision: 1 }, skillsDir: DIRECTORY, env: {}, profile: WORKER_PROFILE }, [], new AbortController().signal)
  const sessions = {
    ensure: vi.fn(ensure),
    prompt: vi.fn(async (session: string, request: string, text: string, mode: 'queue' | 'steer' | { inject: string }, authorize?: () => void) => {
      authorize?.()
      prompts.push({ session, request, mode })
      const handle = backend.get(session) ?? await ensure(session)
      await handle.send({ uuid: messageUuid(session, request), text, delivery: mode })
    }),
    promptedId: (session: string, requestId: string) => messageUuid(session, requestId),
    // Every message this fixture sends stands for one of the host's.
    sentByHost: () => true,
    relay: vi.fn(), holds: vi.fn(async () => false), hold: new BudgetHold(),
    unconsumed: vi.fn((_session: string): { requestId: string; text: string; mode: 'queue' | 'steer' }[] => []),
  }
  const open = () => [...tickets.values()].filter(ticket => !ticket.ended)
  const kv = new Map<string, unknown>()
  const store = { tickets: { get: (id: string) => tickets.get(id), open, list: () => [...tickets.values()] }, triggers: { get: () => undefined }, get: (name: string) => kv.get(name), set: vi.fn(), delete: vi.fn(),
    settings: () => ({ executor: { maxWorkers: max, prepare: '' }, policy: { rules: [] } }), atomic: (work: () => void) => { work() }, afterCommit: (work: () => void) => { work() } }
  const health = { get: () => undefined, set: vi.fn() }
  const executor = new ClaudeExecutor({ backend, subprocess: {} as never, engine: engine as never, store: store as never,
    effects: { enqueue: vi.fn(), handle: (kind: string, handler: (payload: never) => Promise<void>, options?: { limit?: () => number }) => {
      handlers.set(kind, handler); if (options?.limit) limits.set(kind, options.limit) } } as never,
    health: health as never, machine: { stateDir: DIRECTORY }, lifetime: new AbortController().signal, sessions: sessions as never, closing: () => false,
    paused: () => false, environment: () => [], sourceLink: async () => ({}), repliedTo: () => undefined })
  executor.install()
  const add = (ticket: Ticket) => { tickets.set(ticket.id, ticket); return ticket }
  return { backend, executor, engine, sessions, handlers, limits, kv, prompts, add, tickets, failures: () => failures,
    /** Sends a message that starts a worker turn, as a delivery does. */
    async turn(id: string, script: Parameters<FakeBackend['script']>[1][number]) {
      const key = workerSessionId(id)
      const handle = backend.get(key) ?? await ensure(key)
      backend.script(key, [script])
      await handle.send({ uuid: messageUuid(key, `m${Math.random()}`), text: 'go', delivery: 'queue' })
      return handle
    } }
}
/** Lets queued microtasks and zero-delay timers run under the fake clock. */
const flush = (ms = 0) => vi.advanceTimersByTimeAsync(ms)

beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }) })
afterEach(() => { vi.useRealTimers() })

it('keeps its slot and stays working when a turn ends with jobs running, and reports waiting only once they end', async () => {
  const h = setup()
  const ticket = h.add(ticketOf('t1'))
  await h.turn('t1', { text: 'build started', tasks: [{ id: 'job', kind: 'local_bash', description: 'pnpm build', afterTurn: true }] })
  await flush()
  expect(h.executor.activeCount()).toBe(1)
  expect(h.engine.turnEnded).not.toHaveBeenCalled()
  expect(h.engine.report).not.toHaveBeenCalled()
  expect(h.sessions.relay).not.toHaveBeenCalled()
  h.backend.finishTask('worker-t1', 'job')
  await flush()
  expect(h.engine.turnEnded).toHaveBeenCalledWith('t1', ticket.assignments[0]!.id)
  expect(h.engine.report).toHaveBeenCalledWith('t1', { state: 'waiting', summary: 'build started' })
  expect(h.executor.activeCount()).toBe(0)
})

it('reports waiting at once for a turn that ends with no background work', async () => {
  const h = setup()
  h.add(ticketOf('t1'))
  await h.turn('t1', { text: 'all done here' })
  await flush()
  expect(h.engine.report).toHaveBeenCalledWith('t1', { state: 'waiting', summary: 'all done here' })
})

it('stops tasks that ran 30 minutes after the turn ended, and reports waiting with the last words and what was stopped', async () => {
  const h = setup()
  h.add(ticketOf('t1'))
  const handle = await h.turn('t1', { text: 'server up', tasks: [{ id: 'job', kind: 'local_bash', description: 'pnpm dev', afterTurn: true }] })
  await flush(30 * MIN - 1)
  expect(h.engine.report).not.toHaveBeenCalled()
  expect(handle.runningTasks()).toHaveLength(1)
  await flush(1)
  expect(handle.runningTasks()).toHaveLength(0)
  expect(handle.status()).toBe('idle')
  const [, report] = h.engine.report.mock.calls[0]!
  expect(report.state).toBe('waiting')
  expect(report.summary).toContain('server up')
  expect(report.summary).toContain('job (pnpm dev)')
  expect(h.sessions.prompt).toHaveBeenCalledWith('worker-t1', 'killed:job (pnpm dev)', expect.any(String), { inject: expect.any(String) })
  expect(h.executor.activeCount()).toBe(0)
})

it('closes the session at the limit when the backend cannot stop one task, and a later delivery resumes it', async () => {
  const h = setup()
  h.add(ticketOf('t1'))
  const handle = await h.turn('t1', { text: 'working', tasks: [{ id: 'job', description: 'sleep 9999', afterTurn: true }] })
  vi.spyOn(handle, 'stopTask').mockResolvedValue(false)
  await flush(30 * MIN)
  expect(handle.status()).toBe('closed')
  expect(h.backend.get('worker-t1')).toBeUndefined()
  expect(h.engine.report.mock.calls[0]![1].summary).toContain('job (sleep 9999)')
  expect(h.executor.activeCount()).toBe(0)
  const resumed = await h.sessions.ensure('worker-t1')
  expect(resumed.status()).toBe('idle')
})

it('keeps subagents at the limit, but closes the session and says so when the backend cannot stop a single shell job', async () => {
  const h = setup()
  h.add(ticketOf('t1'))
  const handle = await h.turn('t1', { text: 'working', tasks: [{ id: 'job', kind: 'local_bash', description: 'pnpm dev', afterTurn: true },
    { id: 'sub', kind: 'local_agent', description: 'review', afterTurn: true }] })
  const stop = vi.spyOn(handle, 'stopTask').mockResolvedValue(false)
  await flush(30 * MIN)
  // Only the shell job was asked to stop; the subagent was never a target.
  expect(stop.mock.calls.map(([id]) => id)).toEqual(['job'])
  expect(handle.status()).toBe('closed')
  const summary = h.engine.report.mock.calls[0]![1].summary
  expect(summary).toContain('could not stop a single task')
  expect(summary).toContain('job (pnpm dev)')
  expect(summary).toContain('sub (review)')
  expect(h.sessions.prompt).not.toHaveBeenCalledWith('worker-t1', expect.stringMatching(/^killed:/), expect.any(String), expect.anything())
})

it('frees the slot at a handoff, keeps the Report, stops subagents and leaves a shell job running without the 30-minute limit', async () => {
  const h = setup()
  const ticket = h.add(ticketOf('t1', {}, { report: { state: 'ready', summary: 'PR ready', at: AT } }))
  const handle = await h.turn('t1', { text: 'PR ready', tasks: [
    { id: 'server', kind: 'local_bash', description: 'pnpm preview', afterTurn: true }, { id: 'sub', kind: 'local_agent', afterTurn: true }] })
  await flush()
  expect(h.engine.turnEnded).toHaveBeenCalledWith('t1', ticket.assignments[0]!.id)
  expect(handle.runningTasks().map(task => task.id)).toEqual(['server'])
  expect(h.executor.activeCount()).toBe(0)
  await flush(31 * MIN)
  expect(handle.runningTasks().map(task => task.id)).toEqual(['server'])
  expect(h.engine.report).not.toHaveBeenCalled()
  expect(ticket.assignments[0]!.report).toEqual({ state: 'ready', summary: 'PR ready', at: AT })
  // The job's end wakes the worker, whose idle records only the end of its turn.
  h.engine.turnEnded.mockClear()
  await h.turn('t1', { text: 'saw the job end' })
  h.backend.finishTask('worker-t1', 'server')
  await flush()
  expect(h.engine.turnEnded).toHaveBeenCalledTimes(1)
  expect(h.engine.report).not.toHaveBeenCalled()
})

it('stops the background work and ends the look when the Assignment ends', async () => {
  const h = setup()
  const ticket = h.add(ticketOf('t1'))
  const handle = await h.turn('t1', { text: 'running', tasks: [{ id: 'job', kind: 'local_bash', afterTurn: true }, { id: 'sub', kind: 'local_agent', afterTurn: true }] })
  await flush()
  expect(h.executor.activeCount()).toBe(1)
  const assignment = ticket.assignments[0]!
  assignment.state = 'ended'
  h.executor.stop(ticket, assignment, 'stopped by a person')
  await flush()
  expect(handle.runningTasks()).toEqual([])
  expect(h.executor.activeCount()).toBe(0)
  await flush(31 * MIN)
  expect(h.engine.report).not.toHaveBeenCalled()
  expect(h.engine.turnEnded).not.toHaveBeenCalled()
})

it('stops also the shell job a worker left to a person once the Assignment ends', async () => {
  const h = setup()
  const ticket = h.add(ticketOf('t1', {}, { report: { state: 'ready', summary: 'PR ready', at: AT } }))
  const handle = await h.turn('t1', { text: 'PR ready', tasks: [{ id: 'server', kind: 'local_bash', afterTurn: true }] })
  await flush()
  expect(handle.runningTasks()).toHaveLength(1)
  const assignment = ticket.assignments[0]!
  assignment.state = 'ended'
  h.executor.stop(ticket, assignment, 'ended')
  await flush()
  expect(handle.runningTasks()).toEqual([])
})

it('R3-3: discards a Session\'s directories once its Ticket ended for good and its process is gone, never on a retry or an idle close of a live one', async () => {
  const h = setup()
  const ticket = h.add(ticketOf('t1'))
  const handle = await h.turn('t1', { text: 'done' })
  await flush()
  const first = ticket.assignments[0]!
  first.state = 'ended'
  h.executor.stop(ticket, first, 'retried')
  await flush()
  // An idle close of a live Ticket's Session keeps them for its next turn.
  await handle.close({ graceMs: 0 })
  await flush()
  expect(h.backend.discarded).toEqual([])
  // The Ticket ends while its Session is open: the Session stays for a resume, and its directories go when its process ends.
  const open = await h.turn('t1', { text: 'again' })
  await flush()
  ticket.ended = { at: AT, by: 'executor', outcome: 'completed' } as Ticket['ended']
  h.executor.stop(ticket, first, 'completed')
  await flush()
  expect(open.status()).toBe('idle')
  expect(h.backend.discarded).toEqual([])
  await open.close({ graceMs: 0 })
  await flush()
  expect(h.backend.discarded).toEqual(['worker-t1'])
  // A Ticket that ends with no process left loses them at once.
  const other = h.add(ticketOf('t2', { ended: { at: AT, by: 'executor', outcome: 'stopped' } as Ticket['ended'] }))
  h.executor.stop(other, other.assignments[0]!, 'stopped')
  await flush()
  expect(h.backend.discarded).toEqual(['worker-t1', 'worker-t2'])
})

it('records the Inputs a turn took into its history from the consumed event', async () => {
  const h = setup()
  const input: TicketInput = { id: 'in1', kind: 'trigger', triggerId: 'tr2', at: AT }
  h.add(ticketOf('t1', { inputs: [input] }))
  const handle = await h.sessions.ensure('worker-t1')
  h.backend.script('worker-t1', [{ text: 'read' }])
  await handle.send({ uuid: h.sessions.promptedId('worker-t1', 'in1'), text: 'input', delivery: 'steer' })
  await flush()
  expect(h.engine.inputsRead).toHaveBeenCalledWith('t1', ['in1'])
})

it('lets a person\'s message wake its worker in the slot kept beyond the limit, but not a note', async () => {
  const h = setup(1)
  h.add(ticketOf('t1'))
  const gate = new Promise<void>(() => {})
  await h.turn('t1', { gate })
  const text: TicketInput = { id: 'p', kind: 'text', text: 'status?', at: AT } as TicketInput
  const note: TicketInput = { id: 'n', kind: 'note', text: 'fyi', at: AT } as TicketInput
  h.add(ticketOf('t2', { inputs: [text], undelivered: ['p'] }))
  h.add(ticketOf('t3', { inputs: [note], undelivered: ['n'] }))
  expect(h.executor.activeCount()).toBe(1)
  await expect(h.handlers.get('delivery')!({ ticketId: 't3' } as never)).rejects.toBeInstanceOf(Later)
  h.engine.deliveryFailed.mockClear()
  await h.handlers.get('delivery')!({ ticketId: 't2' } as never)
  expect(h.engine.inputsDelivered).toHaveBeenCalledWith('t2', 'a-t2', ['p'])
  expect(h.sessions.prompt).toHaveBeenCalledWith('worker-t2', 'p', 'status?', 'steer', expect.any(Function))
})

it('retries a turn that failed for a passing reason three times, after 15, 30 and 60 seconds, then fails the Ticket', async () => {
  const h = setup()
  h.add(ticketOf('t1'))
  const failing = { text: 'x', result: { isError: true, subtype: 'success', errors: ['API Error: 503 overloaded'] } }
  h.backend.script('worker-t1', [failing, failing, failing])
  await h.turn('t1', failing)
  const turns = () => h.backend.events.filter(event => event.type === 'turn-started').length
  await flush()
  expect(turns()).toBe(1)
  await flush(15_000 - 1)
  expect(turns()).toBe(1)
  await flush(1)
  expect(turns()).toBe(2)
  await flush(30_000 - 1)
  expect(turns()).toBe(2)
  await flush(1)
  expect(turns()).toBe(3)
  await flush(60_000 - 1)
  expect(turns()).toBe(3)
  await flush(1)
  expect(turns()).toBe(4)
  expect(h.prompts.filter(prompt => prompt.request.startsWith('retry:')).map(prompt => prompt.request)).toEqual(['retry:a-t1:1', 'retry:a-t1:2', 'retry:a-t1:3'])
  expect(h.engine.report).toHaveBeenCalledWith('t1', { state: 'failed', summary: expect.stringContaining('503') })
  await flush(10 * MIN)
  expect(turns()).toBe(4)
})

it('fails the Ticket at once for a permanent error', async () => {
  const h = setup()
  h.add(ticketOf('t1'))
  await h.turn('t1', { result: { isError: true, subtype: 'error_max_turns', errors: ['too many turns'] } })
  await flush()
  expect(h.engine.report).toHaveBeenCalledWith('t1', { state: 'failed', summary: 'too many turns' })
  expect(h.prompts.filter(prompt => prompt.request.startsWith('retry:'))).toEqual([])
})

it('E-1: retries an error_during_execution turn the host did not interrupt, and fails at once one it did', async () => {
  const h = setup()
  h.add(ticketOf('t1'))
  const cut = { text: 'x', result: { isError: true, subtype: 'error_during_execution', errors: ['[ede_diagnostic] result_type=user'] } }
  await h.turn('t1', cut)
  await flush(15_000)
  expect(h.prompts.filter(prompt => prompt.request.startsWith('retry:')).map(prompt => prompt.request)).toEqual(['retry:a-t1:1'])
  expect(h.engine.report).not.toHaveBeenCalled()
  h.add(ticketOf('t2'))
  await h.turn('t2', { text: 'x', result: { ...cut.result, interrupted: true } })
  await flush()
  expect(h.engine.report).toHaveBeenCalledWith('t2', { state: 'failed', summary: expect.stringContaining('ede_diagnostic') })
  expect(h.prompts.filter(prompt => prompt.request.startsWith('retry:a-t2'))).toEqual([])
})

it('retries a launch that failed for a passing reason three times, then fails the Ticket', async () => {
  const h = setup()
  const ticket = h.add(ticketOf('t1', {}, { state: 'pending' }))
  h.sessions.ensure.mockRejectedValue(Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }))
  const launch = () => h.handlers.get('launch')!({ ticketId: 't1', assignmentId: ticket.assignments[0]!.id } as never)
  for (let attempt = 0; attempt < 3; attempt++) await expect(launch()).rejects.toThrow('ECONNRESET')
  expect(h.engine.report).not.toHaveBeenCalled()
  await launch()
  expect(h.engine.report).toHaveBeenCalledWith('t1', { state: 'failed', summary: expect.stringContaining('ECONNRESET') })
})

it('does not retry a process that ended outside a turn: nothing was cut, and the next delivery resumes the Session', async () => {
  const h = setup()
  h.add(ticketOf('t1', {}, { report: { state: 'ready', summary: 'PR ready', at: AT } }))
  await h.turn('t1', { text: 'PR ready' })
  await flush()
  h.backend.emit({ type: 'exited', key: 'worker-t1', code: 1, signal: null, error: { class: 'transient', message: 'claude ended (code 1, signal none)' } })
  await flush(10 * MIN)
  expect(h.prompts).toEqual([])
  expect(h.engine.report).not.toHaveBeenCalled()
})

it('delivers again what a worker\'s process was sent and never took when it ended outside a turn (NEW-5)', async () => {
  const h = setup()
  h.add(ticketOf('t1', {}, { report: { state: 'ready', summary: 'PR ready', at: AT } }))
  await h.turn('t1', { text: 'PR ready' })
  await flush()
  h.sessions.unconsumed.mockReturnValueOnce([{ requestId: 'input-ci', text: 'CI failed on main', mode: 'steer' }])
  h.backend.emit({ type: 'exited', key: 'worker-t1', code: 1, signal: null, error: { class: 'transient', message: 'claude ended (code 1, signal none)' } })
  await flush()
  expect(h.sessions.unconsumed).toHaveBeenCalledWith('worker-t1')
  expect(h.prompts).toEqual([{ session: 'worker-t1', request: 'input-ci', mode: 'steer' }])
  expect(h.sessions.prompt).toHaveBeenCalledWith('worker-t1', 'input-ci', 'CI failed on main', 'steer')
  expect(h.engine.report).not.toHaveBeenCalled()
})

it('fails the Ticket when its worker\'s process keeps ending before it takes what it was sent (NEW-5)', async () => {
  const h = setup()
  h.add(ticketOf('t1', {}, { report: { state: 'ready', summary: 'PR ready', at: AT } }))
  await h.turn('t1', { text: 'PR ready' })
  await flush()
  h.sessions.unconsumed.mockReturnValue([{ requestId: 'input-ci', text: 'CI failed on main', mode: 'steer' }])
  for (let attempt = 0; attempt < 4; attempt++) {
    h.backend.emit({ type: 'exited', key: 'worker-t1', code: 1, signal: null, error: { class: 'transient', message: 'claude ended (code 1, signal none)' } })
    await flush()
  }
  expect(h.prompts).toHaveLength(3)
  expect(h.engine.report).toHaveBeenCalledWith('t1', { state: 'failed', summary: expect.stringContaining('claude ended') })
})

it('delivers what a cut turn\'s process never took before telling the worker to go on (NEW-5)', async () => {
  const h = setup()
  h.add(ticketOf('t1'))
  h.sessions.unconsumed.mockReturnValueOnce([{ requestId: 'input-ci', text: 'CI failed on main', mode: 'steer' }])
  await h.turn('t1', { exit: { code: 1, signal: null } })
  await flush(15_000)
  expect(h.prompts).toEqual([{ session: 'worker-t1', request: 'input-ci', mode: 'steer' }, { session: 'worker-t1', request: 'retry:a-t1:1', mode: 'queue' }])
})

it('does not deliver an Assignment whose Session a person took over while the launch prepared', async () => {
  const h = setup()
  const ticket = h.add(ticketOf('t1', {}, { state: 'pending' }))
  const opened = Promise.withResolvers<void>()
  const ensure = h.sessions.ensure.getMockImplementation()!
  h.sessions.ensure.mockImplementationOnce(async (id: string) => { await opened.promise; return ensure(id) })
  const launch = h.handlers.get('launch')!({ ticketId: 't1', assignmentId: ticket.assignments[0]!.id } as never)
  await flush()
  h.kv.set(KV.executor.takeover('t1'), true)
  opened.resolve()
  await expect(launch).rejects.toBeInstanceOf(Later)
  expect(h.prompts).toEqual([])
  expect(h.engine.assignmentStarted).not.toHaveBeenCalled()
  expect(h.engine.report).not.toHaveBeenCalled()
})

it('holds all work while the usage limit is reached, then resumes the worker it stopped once the limit resets', async () => {
  const h = setup()
  h.add(ticketOf('t1'))
  const pending = h.add(ticketOf('t2', {}, { state: 'pending' }))
  const resetsAt = new Date(Date.now() + 60 * MIN).toISOString()
  await h.turn('t1', { exit: { code: 143, signal: null, error: { class: 'budget-hold', code: 'usage_limit', message: `usage limit reached until ${resetsAt}`, resetsAt } } })
  await flush()
  expect(h.sessions.hold.active()).toBe(true)
  expect(h.sessions.hold.endsAt()).toBe(resetsAt)
  expect(h.engine.report).not.toHaveBeenCalled()
  expect(h.limits.get('launch')!()).toBe(0)
  expect(h.limits.get('delivery')!()).toBe(0)
  await expect(h.handlers.get('launch')!({ ticketId: 't2', assignmentId: pending.assignments[0]!.id } as never)).rejects.toBeInstanceOf(Later)
  await flush(60 * MIN - 1)
  expect(h.prompts).toEqual([])
  expect(h.backend.get('worker-t1')).toBeUndefined()
  await flush(1)
  expect(h.sessions.hold.active()).toBe(false)
  expect(h.limits.get('launch')!()).toBeGreaterThan(0)
  // The fake clock runs a zero-delay timer set during a tick one millisecond later.
  await flush(1)
  expect(h.prompts).toEqual([expect.objectContaining({ session: 'worker-t1', request: expect.stringMatching(/^limit-reset:a-t1:/), mode: 'queue' })])
  expect(h.backend.get('worker-t1')).toBeDefined()
  expect(h.engine.report).not.toHaveBeenCalledWith('t1', expect.objectContaining({ state: 'failed' }))
})

it('holds for 15 minutes when the limit gives no reset time', async () => {
  const h = setup()
  h.add(ticketOf('t1'))
  await h.turn('t1', { exit: { code: 143, signal: null, error: { class: 'budget-hold', code: 'usage_limit', message: 'usage limit reached' } } })
  await flush()
  expect(h.sessions.hold.active()).toBe(true)
  expect(Date.parse(h.sessions.hold.endsAt()!) - Date.now()).toBe(15 * MIN)
  await flush(15 * MIN)
  expect(h.sessions.hold.active()).toBe(false)
  await flush(1)
  expect(h.prompts.at(-1)).toMatchObject({ session: 'worker-t1', request: expect.stringMatching(/^limit-reset:a-t1:/) })
  expect(h.engine.report).not.toHaveBeenCalledWith('t1', expect.objectContaining({ state: 'failed' }))
})

it('holds instead of failing the Ticket once rate_limit results persist past their three retries (PORT-PLAN 3.5)', async () => {
  const h = setup()
  h.add(ticketOf('t1'))
  const limited = { result: { isError: true, subtype: 'success', errors: ['API Error: Rate limited'], assistantError: 'rate_limit', status: 429 } }
  h.backend.script('worker-t1', [limited, limited, limited])
  await h.turn('t1', limited)
  await flush(15_000 + 30_000 + 60_000)
  expect(h.prompts.filter(prompt => prompt.request.startsWith('retry:')).map(prompt => prompt.request)).toEqual(['retry:a-t1:1', 'retry:a-t1:2', 'retry:a-t1:3'])
  await flush()
  expect(h.engine.report).not.toHaveBeenCalledWith('t1', expect.objectContaining({ state: 'failed' }))
  expect(h.sessions.hold.active()).toBe(true)
  await flush(15 * MIN)
  await flush(1)
  expect(h.prompts.at(-1)).toMatchObject({ session: 'worker-t1', request: expect.stringMatching(/^limit-reset:a-t1:/) })
})
