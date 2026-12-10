/** Claude executor: manages one persistent worker session and workspace directory per ticket, on `ClaudeBackend` events. */
import { mkdir, rmdir, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { key, latestAssignment, latestReport, liveTicket, runningAssignment, threadKey, waitsForPerson } from '../core/index.ts'
import type { AssessmentOutcome, Assignment, EngineForExecutor, Execution, Executor, Mandate, PolicyEffect, Ticket, TicketInput, Trigger }
  from '../core/index.ts'
import type { Machine } from '../deployment.ts'
import { classify } from '../backend/errors.ts'
import type { BackendEvent, ClaudeBackend, SessionHandle } from '../backend/types.ts'
import { KV } from '../kv.ts'
import type { Subprocess } from '../infra/subprocess.ts'
import { NO_REPLACED_HISTORY, runAsWorker, verifyDirectory } from '../infra/environment.ts'
import type { Settings } from '../policy.ts'
import type { Store } from '../app/store.ts'
import { Later, type Effects } from '../app/effects.ts'
import { executionRoot, type Variable } from '../app/execution-environment.ts'
import type { Sessions } from '../app/sessions.ts'
import type { Unconsumed as Message } from '../app/delivery.ts'
import { WorktreeNameSchema } from '../app/assessment.ts'
import { resultRelay } from '../app/notices.ts'
import type { HealthEntry } from '../infra/health.ts'
import { runningTasks, stopBackground, stopTasks, until, untilQuiet } from './background.ts'

const now = (): string => new Date().toISOString()
/** Returns the worker session ID (`worker-<ticketId>`) for a ticket. */
export const workerSessionId = (ticketId: string): string => `worker-${ticketId}`
/** Returns the ticket ID for a worker session ID (`worker-<ticketId>`), or undefined for non-worker sessions. */
export const ticketOfSession = (sessionId: string): string | undefined => sessionId.startsWith('worker-') ? sessionId.slice('worker-'.length) : undefined
/** Maximum runtime for a workspace prepare command. */
const PREPARE_TIMEOUT_MS = 10 * 60_000
/** Maximum transient retry attempts for a launch or worker turn, and the initial backoff before resuming a turn. */
const TRANSIENT_TRIES = 3, TRANSIENT_BACKOFF_MS = 15_000
/** How long a worker's background work may run on after its turn ended before it is stopped and the worker reported waiting. */
const BACKGROUND_LIMIT_MS = 30 * 60_000
/** How long a host stop waits for the workers' background work to stop. */
const SHUTDOWN_STOP_MS = 10_000
/** How long a takeover waits for the process to end on SIGINT before SIGTERM. */
const TAKEOVER_CLOSE_MS = 5000
/** How long a worker that goes on after a passing failure waits for a worker slot, or for processing to resume, between looks. */
const SLOT_WAIT_MS = 5000
/** True when an input comes from a person (a non-context human trigger or a direct text input such as a status request). */
const fromPerson = (input?: TicketInput): boolean => input?.kind === 'trigger' ? !!input.human && !input.context : input?.kind === 'text'
/**
 * Internal error thrown when a ticket's workspace prepare command fails during launch.
 * ClaudeExecutor catches it to mark the ticket failed immediately rather than retrying automatically, because an existing directory counts as prepared and an automatic retry would treat whatever a failed prepare command left behind in the directory as a prepared workspace.
 */
class PrepareFailed extends Error {}
const PASSING = new RegExp(['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EAI_AGAIN', 'ENOTFOUND', 'EPIPE', 'UND_ERR', 'socket hang up', 'fetch failed',
  'network error', 'overloaded', 'rate limit', '\\b(?:408|429|50[0-4])\\b'].join('|'), 'i')
/**
 * True when an error represents a transient network or model-provider failure: an HTTP 408, 429, or 5xx status, or a
 * connection that was refused, reset, timed out, or could not resolve its host.
 */
export function transient(error: unknown): boolean {
  const status = (error as { status?: unknown } | undefined)?.status
  if (typeof status === 'number') return status === 408 || status === 429 || status >= 500
  const text = error instanceof Error ? `${error.name} ${error.message} ${String((error as { code?: unknown }).code ?? '')}` : String(error)
  return PASSING.test(text)
}
/** Appends a stable 12-character ticket ID suffix to a validated English worktree name. */
const ticketWorktreeName = (name: string, id: string): string => `${WorktreeNameSchema.parse(name)}-${id.slice(0, 12)}`
/** Host dependencies used by `ClaudeExecutor`. */
export interface ExecutorHost {
  /** The Claude backend: worker session handles and the events the Executor follows. */
  readonly backend: Pick<ClaudeBackend, 'on' | 'get' | 'discard'>
  /** Runs workspace prepare commands. */
  readonly subprocess: Subprocess
  /** Where the Executor reports what happened to Assignments and Inputs. */
  readonly engine: Pick<EngineForExecutor, 'assignmentStarted' | 'inputsDelivered' | 'inputsRead' | 'turnEnded' | 'deliveryFailed' | 'report'
    | 'assignmentInterrupted'>
  readonly store: Pick<Store, 'tickets' | 'triggers' | 'get' | 'set' | 'delete' | 'settings' | 'atomic' | 'afterCommit'>
  /** Durable effect queue through which launches and input deliveries run. */
  readonly effects: Pick<Effects, 'enqueue' | 'handle'>
  /** The `worker` health entry, which reports whether background worker event handling failed. */
  readonly health: HealthEntry
  readonly machine: Pick<Machine, 'stateDir'>
  readonly lifetime: AbortSignal
  /** Session manager for worker sessions and for relaying worker reports to the main Session. */
  readonly sessions: Pick<Sessions, 'ensure' | 'prompt' | 'promptedId' | 'sentByHost' | 'relay' | 'holds' | 'hold' | 'unconsumed'>
  closing(): boolean
  /** Whether processing is paused, which holds launches and input deliveries. */
  paused(): boolean
  /** Execution environment variables for `ticket`, passed to its workspace prepare command. */
  environment(ticket: Ticket): Variable[]
  sourceLink(trigger: Trigger, signal?: AbortSignal): Promise<{ source_url?: string; source_url_read?: string }>
  /** Stored Trigger of the message `trigger` replies to, when it replies to one. */
  repliedTo(trigger: Trigger): Trigger | undefined
}
/** Looks up a ticket's origin trigger in Store. */
export const sourceTrigger = (host: { store: Pick<Store, 'triggers'> }, ticket: Ticket): Trigger | undefined =>
  host.store.triggers.get(ticket.origin.triggerId)

/**
 * Returns additional system-prompt mandate instructions for a worker beyond the request: for work accepted proactively under
 * rules (`strength === 'inferred'`), restricts authorization to small internal changes within the rule scope; returns `''` for explicit requests.
 */
export function mandateInstructions(mandate: Pick<Mandate, 'strength'>): string {
  return mandate.strength === 'inferred' ? 'This ticket has limited proactive authorization. Independently verify that it is a small change '
    + 'internal to one module within the accepted rule scope. If it requires public-interface or behavior changes, new interaction, product '
    + 'decisions or clarification, stop and report dropped; do not expand scope.' : ''
}
/** Builds a newly accepted ticket's Execution metadata: its worktree name, workspace directory, and assignment text. */
export function ticketExecution(ticket: Ticket, outcome: Extract<AssessmentOutcome, { kind: 'accept' }>, settings: Settings,
  stateDir: string): Execution {
  const name = ticketWorktreeName(outcome.name ?? '', ticket.id)
  const source = ticket.origin.triggerId
  const note = outcome.note ? `\nRouting note (not the source request): ${outcome.note}` : ''
  const ruleIds = ticket.mandate.basis.rules
  const rules = settings.policy.rules.filter(rule => ruleIds?.includes(rule.id))
    .map(rule => `\n- ${rule.name} (${rule.id}): ${rule.instruction}`).join('')
  const precedence = rules ? `\nMatched rules; their procedure and communication instructions take precedence over the default acknowledgement and messaging policy for this ticket:${rules}` : ''
  // The origin trigger is delivered alongside the assignment, so `assignment` omits the trigger text.
  const assignment = ticket.mandate.strength === 'inferred' && ruleIds
    ? `Proactively accepted under ${ruleIds.join(', ')}. Scope: ${outcome.scope}.${precedence}${note}`
    : note.trim()
  return { name, directory: join(executionRoot(settings, stateDir), name), assignment }
}
/** Character limits for inline assignment and trigger text in worker messages; longer text is read via its resource. */
const ASSIGNMENT_CHARS = 1500, TRIGGER_CHARS = 600
/** Returns `text` up to `limit` characters, or a truncated preview with total character count and the resource path to read the full text. */
const capped = (text: string, limit: number, read: string) =>
  text.length <= limit ? { text } : { text: `${text.slice(0, limit)}…`, chars: text.length, read }
/**
 * Formats a Trigger for worker delivery: author, thread, timestamp, text up to `TRIGGER_CHARS`, source message link,
 * optional routing note, and a preview of the replied-to message when the worker has not yet seen it.
 */
export function triggerMessage(trigger: Trigger, link: { source_url?: string; source_url_read?: string }, note?: string, repliesTo?: Trigger) {
  return { trigger_id: trigger.id, from: trigger.actor.id, thread: threadKey(trigger.threads[0]!), at: trigger.at,
    ...capped(trigger.text, TRIGGER_CHARS, `trigger/${trigger.id}`), ...link, ...(note ? { routing_note: note } : {}),
    ...(repliesTo ? { replies_to: { trigger_id: repliesTo.id, preview: repliesTo.text.replace(/\s+/g, ' ').slice(0, 160) } } : {}) }
}
/** Formats a peer trigger from the ticket's acceptance batch with author, timestamp, 160-character preview, and read resource path. */
export const batchLine = (trigger: Trigger) => ({ trigger_id: trigger.id, from: trigger.actor.id, at: trigger.at,
  preview: trigger.text.replace(/\s+/g, ' ').slice(0, 160), read: `trigger/${trigger.id}` })
/** Returns the other triggers in a ticket's origin batch (excluding the primary `origin.triggerId`), oldest first. */
export const batchOf = (host: { store: Pick<Store, 'triggers'> }, ticket: Ticket): Trigger[] => ticket.origin.triggerIds
  .filter(id => id !== ticket.origin.triggerId).flatMap(id => host.store.triggers.get(id) ?? [])
const RESUMED = 'This ticket ended earlier and the message that follows, on its thread, resumed it under the same mandate. If it asks for '
  + 'more within the original scope, inspect the worktree, git history and PR state and continue; if it asks for work beyond that scope or '
  + 'for another ticket, hand it back with orchestrator_trigger_handback and report dropped; if it needs nothing, such as thanks, '
  + 'report dropped without a message. Report ready when the follow-up is done. Do not repeat completed work.'
const RETRIED = 'A person retried this ticket. Continue the assignment from the current worktree, git history and PR state.'
/** Formats a policy-change input for the worker; inputs recorded before `effect` existed fall back to a general notice. */
function policyMessage(effect?: PolicyEffect): string {
  if (!effect) return 'Policy change: the access or admission rules changed. Check that the remaining work stays within the assignment.'
  return ['Policy change:',
    ...(effect.rules ?? []).map(rule => rule.change === 'disabled'
      ? `Rule ${rule.name} (${rule.id}), which this ticket was accepted under, no longer applies: finish only a change within it, or report dropped.`
      : `Rule ${rule.name} (${rule.id}), which this ticket was accepted under, changed. Keep the remaining work within it as it reads now: ${rule.instruction}`),
    ...effect.proactive === false ? ['Work inferred from a rule is no longer accepted, as the accept mode is no longer auto: finish only '
      + 'what is in progress within the assignment, or report dropped, and take on nothing new.'] : [],
    ...effect.requesterAllowed === false ? [`The sender this ticket is for, ${effect.requester ? `${effect.requester.id} on ${effect.requester.source}` : 'who '
      + 'asked for it'}, may no longer start work here: finish the assignment within its scope, and take no new requests from them on it.`] : []].join('\n')
}
/** Resource path under which a worker session reads the full text of a ticket input. */
export const inputResource = (ticketId: string, inputId: string): string => `ticket/${ticketId}/input/${key(inputId)}`
/**
 * Formats a ticket input for worker delivery: a `trigger` rendered via `trigger` (or by its ID and read path when absent),
 * a `policy-changed` notice, a `resumed` notice, an orchestrator `note`, or a `text` input as written.
 * Returns `undefined` for legacy `reopen` inputs, which are historical only because the schema 11 migration converted pending reopen inputs into text inputs.
 */
export function inputMessage(input: TicketInput, trigger?: object): string | undefined {
  // Mark triggers arriving on context-only subscriptions so the worker knows they are not addressed to the ticket.
  if (input.kind === 'trigger') return JSON.stringify({ ...trigger ?? { trigger_id: input.triggerId, read: `trigger/${input.triggerId}` },
    ...input.context ? { context: true } : {} })
  if (input.kind === 'policy-changed') return policyMessage(input.effect)
  if (input.kind === 'resumed') return RESUMED
  if (input.kind === 'note') return `Note from the orchestrator, for context only: ${input.text}`
  return input.kind === 'text' ? input.text : undefined
}
/**
 * Tracks active and starting worker sessions against the configured concurrency limit: a ticket holds a slot while its
 * worker's turn runs, while its shell jobs or subagents run after that turn ended, and while a launch or wake starts that worker.
 * ClaudeExecutor reserves slots synchronously before awaiting launch or wake work so two starts cannot take the last slot,
 * and allows one extra slot beyond the limit for human follow-ups (`by === 'person'`) so they never wait behind new launches.
 */
export class WorkerSlots {
  /** Tickets currently holding a startup slot, mapped to whether the start is a launch, a wake, or a wake for a person's message. */
  private readonly starting = new Map<string, 'launch' | 'wake' | 'person'>()
  /**
   * @param running - Returns the ticket IDs whose worker holds a slot (see `ClaudeExecutor.running`).
   * @param max - Returns the configured maximum number of concurrent worker slots.
   */
  constructor(private readonly running: () => string[], private readonly max: () => number) {}
  /** Number of slots currently in use across running workers and starting reservations. */
  used(): number { return new Set([...this.running(), ...this.starting.keys()]).size }
  /** How many launches may run concurrently: the slots not held by a running worker or a wake reservation. */
  launches(): number {
    const wakes = [...this.starting].flatMap(([ticketId, by]) => by !== 'launch' ? [ticketId] : [])
    return this.max() - new Set([...this.running(), ...wakes]).size
  }
  /**
   * Reserves a startup slot for `ticketId`; idempotent if `ticketId` already holds a starting slot.
   * A wake for a person's message (`by === 'person'`) may use one extra slot beyond `max()`.
   * Call `free(ticketId)` once the worker turn is running or the launch/wake attempt ends.
   * @throws Later when no slot is free.
   */
  reserve(ticketId: string, by: 'launch' | 'wake' | 'person'): void {
    if (this.starting.has(ticketId)) return
    if (this.used() >= this.max() + (by === 'person' ? 1 : 0)) throw new Later('No worker slot is free')
    this.starting.set(ticketId, by)
  }
  /** Releases `ticketId`'s starting slot once its worker session is running or the launch/wake attempt has ended. */
  free(ticketId: string): void { this.starting.delete(ticketId) }
}

/**
 * Executes ticket assignments in persistent per-ticket Claude worker sessions and isolated workspace directories.
 * Queues launches and input deliveries through Effects, manages concurrency with WorkerSlots, listens for `turn-started`,
 * `turn-ended`, `consumed`, `task` and `exited` events of the backend, and reports status transitions back to Engine.
 * Runtime, Engine, worker tools, and management routes use this class to prepare, launch, deliver to, stop, and resume ticket assignments.
 */
export class ClaudeExecutor implements Executor {
  private readonly disposers: (() => void)[] = []
  private readonly slots: WorkerSlots
  /** Transient failure counts tried so far: keyed by `assignment.id` for worker turns and `launch:<assignment.id>` for launches. */
  private readonly transient = new Map<string, number>()
  /** Assignment IDs currently waiting on a transient-failure backoff timer before resuming their worker turn. */
  private readonly resuming = new Set<string>()
  /**
   * Assignments whose worker the usage limit stopped, mapped to their ticket and what its process was sent and never took, told to
   * continue once the limit resets.
   */
  private readonly held = new Map<string, { ticketId: string; lost: readonly Message[] }>()
  /** Tickets whose worker's turn runs, so a process that ends outside a turn is told apart from one that cut a turn. */
  private readonly turning = new Set<string>()
  /**
   * The looks at background work of workers that went idle, by ticket, which hold their slots; a look ends when its worker
   * runs again or its Assignment ends.
   */
  private readonly settling = new Map<string, AbortController>()
  /** The stops of tickets' background work that run, by ticket, which a launch or a delivery of the ticket waits for. */
  private readonly stopping = new Map<string, Promise<void>>()
  /** The tasks workers left to a person when they handed off, by ticket. */
  private readonly left = new Map<string, Set<string>>()
  /**
   * When a message the host did not send, such as one a person wrote directly into a worker's Session, last reached it, by ticket.
   * The ticket does not record such a message, and the backend tells it apart only as a `consumed` uuid the host never sent.
   */
  private readonly personal = new Map<string, string>()
  /** Tickets whose Session is waiting to be closed for a takeover. */
  private readonly releasing = new Set<string>()
  /** Tickets whose worker went idle and whose look at it has not yet started, so several turn ends before the idle make one look. */
  private readonly idling = new Set<string>()
  /** The timers of workers that go on after a passing failure, which dispose clears. */
  private readonly timers = new Set<ReturnType<typeof setTimeout>>()
  /** Registers the `launch` and `delivery` effect handlers; both are held (concurrency limit 0) while processing is paused. */
  constructor(private readonly host: ExecutorHost) {
    this.slots = new WorkerSlots(() => host.store.tickets.open().filter(ticket => this.running(ticket)).map(ticket => ticket.id),
      () => host.store.settings().executor.maxWorkers)
    // Each launch reserves a worker slot so launches run concurrently while slots are free.
    host.effects.handle('launch', payload => this.launchQueued(payload), { limit: () => this.holding() ? 0 : this.slots.launches(),
      retry: [5000, 300_000] })
    // Failed input deliveries are recorded on the ticket itself rather than reported through the `delivery` effect health entry (`quiet: true`).
    host.effects.handle('delivery', payload => this.deliverQueued(payload.ticketId), { limit: () => this.holding() ? 0 : 4, quiet: true })
  }
  /** Populates a newly accepted ticket's `execution` attributes (worktree name, workspace directory, and assignment text). */
  prepare(ticket: Ticket, outcome: Extract<AssessmentOutcome, { kind: 'accept' }>): Ticket {
    return { ...ticket, execution: ticketExecution(ticket, outcome, this.host.store.settings(), this.host.machine.stateDir) }
  }
  /**
   * Runs the configured `executor.prepare` command for a new ticket workspace in its parent directory with the ticket's
   * execution environment variables, then verifies the directory as the worker sees it.
   * A failed prepare command throws `PrepareFailed`, which is not retried automatically; an empty directory it left is removed, a non-empty one kept.
   * @throws PrepareFailed with the command's output when the prepare command fails.
   */
  private async prepareDirectory(ticket: Ticket): Promise<void> {
    const directory = ticket.execution?.directory ?? ''
    await mkdir(dirname(directory), { recursive: true })
    const command = this.host.store.settings().executor.prepare.trim()
    const env = Object.fromEntries(this.host.environment(ticket).map(variable => [variable.key, variable.value]))
    // Enforce a timeout so a hung prepare command (such as on a credential prompt) fails the ticket instead of holding a worker slot indefinitely.
    const signal = AbortSignal.any([this.host.lifetime, AbortSignal.timeout(PREPARE_TIMEOUT_MS)])
    // The host's git here runs unsandboxed with `GIT_CONFIG_GLOBAL` set to the worker git configuration, so it runs no hook a config file
    // names; `GIT_CONFIG_*` entries take precedence over every config file (git-config ENVIRONMENT). It also ignores replace refs and
    // grafts, so nothing a worker wrote into a repository it could reach changes the base this Ticket checks out (R3-1).
    if (command) await runAsWorker(this.host.subprocess, ['sh', '-c', command], dirname(directory), signal,
      { ...env, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: '/dev/null', ...NO_REPLACED_HISTORY })
      .catch(async (error: unknown) => {
        // Remove an empty directory left by a failed prepare command so a later retry does not treat it as already prepared.
        await rmdir(directory).catch(() => { /* Absent, or holding what the command wrote, which the output explains. */ })
        throw new PrepareFailed(`The prepare command failed: ${error instanceof Error ? error.message : String(error)}`)
      })
    await mkdir(directory, { recursive: true })
    await verifyDirectory(directory, this.host.subprocess, this.host.lifetime)
  }
  /** Enqueues a `launch` effect for an accepted or resumed assignment; launches start in queue order as worker slots free up. */
  start(ticket: Ticket, assignment: Assignment): void {
    this.host.effects.enqueue('launch', assignment.id, { ticketId: ticket.id, assignmentId: assignment.id })
  }
  /** Enqueues a `delivery` effect to steer pending inputs into `ticket`'s running worker session. */
  deliver(ticket: Ticket, _assignment: Assignment): void { this.host.effects.enqueue('delivery', ticket.id, { ticketId: ticket.id }) }
  /** Launches a queued assignment unless its ticket ended or a newer assignment replaced it meanwhile. */
  private async launchQueued({ ticketId, assignmentId }: { ticketId: string; assignmentId: string }): Promise<void> {
    const ticket = this.host.store.tickets.get(ticketId)
    const assignment = ticket && latestAssignment(ticket)
    if (!ticket || !liveTicket(ticket) || assignment?.id !== assignmentId || assignment.state !== 'pending') return
    // The Assignment stays pending; releasing the takeover launches it.
    if (this.takenOver(ticketId)) return
    this.slots.reserve(ticketId, 'launch')
    try { await this.launch(ticket, assignment); this.transient.delete(`launch:${assignmentId}`) }
    catch (error) {
      // Shutdown or pause re-queues the launch for resume, and transient network/provider errors retry with backoff.
      // A failed prepare command is not retried automatically because an existing directory counts as prepared, so retrying
      // would treat whatever a failed prepare command left behind in the directory as a prepared workspace; instead the
      // ticket is marked failed and waits until new human input or an explicit retry arrives.
      if (this.host.closing() || error instanceof Later) throw error
      if (!(error instanceof PrepareFailed) && this.retries(`launch:${assignmentId}`, transient(error))) throw error
      this.launchFailed(ticketId, assignmentId, error)
    } finally { this.slots.free(ticketId) }
  }
  /**
   * Delivers queued inputs to a running assignment one by one, re-reading ticket state before each delivery so delivery
   * stops immediately if the ticket ended or another assignment took over.
   */
  private async deliverQueued(ticketId: string): Promise<void> {
    // A stop of the worker's background work ends with a cancel, which would drop what is delivered meanwhile.
    await this.stopped(ticketId)
    if (this.takenOver(ticketId)) return
    const first = this.host.store.tickets.get(ticketId)
    const target = first && liveTicket(first) ? runningAssignment(first) : undefined
    if (!first || !target || !first.undelivered.length) return
    let woken = false
    try {
      for (;;) {
        const ticket = this.host.store.tickets.get(ticketId)
        const assignment = ticket && liveTicket(ticket) ? runningAssignment(ticket) : undefined
        const inputId = ticket?.undelivered[0]
        if (!ticket || !assignment || inputId === undefined || this.takenOver(ticketId)) return
        // Waking an idle worker reserves a slot (including the extra slot reserved for human follow-ups).
        const sessionId = workerSessionId(ticketId)
        if (!woken && !this.running(ticket)) {
          // A person's message wakes its worker ahead of new launches, in the slot kept for it.
          const person = ticket.undelivered.some(id => fromPerson(ticket.inputs.find(item => item.id === id)))
          this.slots.reserve(ticketId, person ? 'person' : 'wake')
          woken = true
        }
        const input = ticket.inputs.find(item => item.id === inputId)
        try {
          // Recreate the worker session if it was externally deleted.
          if (!this.host.backend.get(sessionId)) {
            await this.host.sessions.ensure(sessionId, ticket.execution?.directory ?? '', ticket.title, 'worker')
          }
          if (input) await this.deliverInput(ticket, assignment, input)
        } catch (error) {
          if (this.host.closing() || error instanceof Later) throw error
          const current = this.host.store.tickets.get(ticketId)
          if (!current || !liveTicket(current) || runningAssignment(current)?.id !== assignment.id) return
          this.host.engine.deliveryFailed(ticketId, assignment.id, String(error))
          throw error
        }
        this.host.engine.inputsDelivered(ticketId, assignment.id, [inputId])
      }
    } finally { if (woken) this.slots.free(ticketId) }
  }
  private async deliverInput(ticket: Ticket, assignment: Assignment, input: TicketInput): Promise<void> {
    // Re-check right before session delivery because the ticket may have ended while awaiting `sourceLink`.
    const live = () => {
      const current = this.host.store.tickets.get(ticket.id)
      if (!current || !liveTicket(current) || runningAssignment(current)?.id !== assignment.id) throw new Error('The ticket ended or another Assignment took it over')
      // A stop of the worker's background work that started meanwhile ends with a cancel, which would drop the Input.
      if (this.stopping.has(ticket.id)) throw new Later('The worker\'s background work is stopping')
      // A takeover or a usage limit hold that began while the Input was prepared holds it; releasing the takeover queues it again.
      if (this.takenOver(ticket.id)) throw new Later('A person took the Session over')
      if (this.host.sessions.hold.active()) throw new Later('The usage limit holds deliveries')
    }
    live()
    const trigger = input.kind === 'trigger' ? await this.triggerCard(ticket, input.triggerId, input.note) : undefined
    const message = inputMessage(input, trigger)
    if (message === undefined) return
    const text = message.length > ASSIGNMENT_CHARS ? JSON.stringify(capped(message, ASSIGNMENT_CHARS, inputResource(ticket.id, input.id))) : message
    await this.host.sessions.prompt(workerSessionId(ticket.id), input.id, text, 'steer', live)
  }
  /** Formats a trigger on `ticket` for the worker, including a preview of the replied-to message when the worker has not yet seen it. */
  private async triggerCard(ticket: Ticket, triggerId: string, note?: string): Promise<object | undefined> {
    const trigger = this.host.store.triggers.get(triggerId)
    if (!trigger) return undefined
    const parent = this.host.repliedTo(trigger)
    const seen = parent && (parent.id === ticket.origin.triggerId || ticket.inputs.some(item => item.kind === 'trigger' && item.triggerId === parent.id))
    return triggerMessage(trigger, await this.host.sourceLink(trigger), note, seen ? undefined : parent)
  }
  /**
   * After the ending transaction commits (so a rollback leaves the worker working, and a launch the same transaction queued
   * starts after it): ends the look at its background work, interrupts its turn unless its last word was a `ready` or `dropped`
   * report with no Input delivered since, and stops its background tasks, including those it left to a person. When the Ticket
   * ended for good and its Session's process is gone, the Session's cache and temporary directories go.
   */
  stop(ticket: Ticket, assignment: Assignment, _reason: string): void {
    this.transient.delete(assignment.id); this.transient.delete(`launch:${assignment.id}`)
    const report = assignment.report
    const busy = !!assignment.deliveredAt && !!report && assignment.deliveredAt >= report.at
    const ownTurn = (report?.state === 'ready' || report?.state === 'dropped') && !busy
    const sessionId = workerSessionId(ticket.id)
    const ended = !liveTicket(ticket)
    this.host.store.afterCommit(() => {
      this.settling.get(ticket.id)?.abort()
      const handle = this.host.backend.get(sessionId)
      // Its background tasks stop with it, also those of a worker that ends its own turn.
      this.track(ticket.id, (async () => {
        if (handle && !ownTurn) await handle.interrupt().catch(() => {})
        if (handle) await stopBackground(handle)
        // The Session stays open for a resume; its directories go once its process is gone (here, or at its `exited`, R3-3).
        if (ended && (!handle || handle.status() === 'closed')) await this.host.backend.discard(sessionId)
      })())
      this.left.delete(ticket.id); this.personal.delete(ticket.id)
    })
  }
  /** A stop of a ticket's background work, which a launch or a delivery of the ticket waits for while it runs. */
  private track(ticketId: string, stop: Promise<unknown>): void {
    const entry: Promise<void> = Promise.all([this.stopping.get(ticketId), stop.catch(() => {})]).then(() => {})
      .finally(() => { if (this.stopping.get(ticketId) === entry) this.stopping.delete(ticketId) })
    this.stopping.set(ticketId, entry)
    void this.background(stop.then(() => {}))
  }
  /** Wait for a stop of the ticket's background work that runs, unless the host stops first. */
  private async stopped(ticketId: string): Promise<void> {
    const stopping = this.stopping.get(ticketId)
    if (stopping) await until(stopping, this.host.lifetime)
  }
  /**
   * On a host stop, for a bounded time: close each loaded worker session, which ends its background tasks and its turn; a later
   * start resumes it, and a message handed over but not yet taken is delivered again.
   */
  async shutdown(): Promise<void> {
    const handles = this.host.store.tickets.list().map(ticket => this.host.backend.get(workerSessionId(ticket.id)))
      .filter((handle): handle is SessionHandle => handle !== undefined)
    this.left.clear(); this.personal.clear()
    await until(Promise.allSettled(handles.map(handle => handle.close({ graceMs: SHUTDOWN_STOP_MS }))), undefined, SHUTDOWN_STOP_MS)
  }
  /** Whether a person took over `ticketId`'s Session: no process of it runs and no Input reaches it until released. */
  takenOver(ticketId: string): boolean { return this.host.store.get(KV.executor.takeover(ticketId)) === true }
  /** Whether `ticketId` is taken over, and whether its process still runs, waiting for its turn to end before it closes. */
  takeoverState(ticketId: string): { on: boolean; pending: boolean } {
    const on = this.takenOver(ticketId), handle = on ? this.host.backend.get(workerSessionId(ticketId)) : undefined
    return { on, pending: !!handle && handle.status() !== 'closed' }
  }
  /**
   * Hands `ticketId`'s Session to a person (`on`), who works in it with `claude --resume <uuid>`, or takes it back. The flag is stored,
   * so a restart keeps it. Taking over closes the Session's process once its running turn ended (its background tasks end with it)
   * and holds launches and Input deliveries, which stay queued on the ticket; releasing queues them, and the next delivery resumes
   * the Session with what the person did in it.
   */
  takeover(ticketId: string, on: boolean): { on: boolean; pending: boolean } {
    if (on) { this.host.store.set(KV.executor.takeover(ticketId), true); this.close(ticketId) }
    else if (this.takenOver(ticketId)) { this.host.store.delete(KV.executor.takeover(ticketId)); this.release(ticketId) }
    return this.takeoverState(ticketId)
  }
  /** Closes the Session of a taken-over ticket once its turn ended. */
  private close(ticketId: string): void {
    const handle = this.host.backend.get(workerSessionId(ticketId))
    if (!handle || this.releasing.has(ticketId)) return
    this.releasing.add(ticketId)
    void this.background((async () => {
      try {
        await handle.whenIdle()
        // The idle handling of the turn that just ended reads the live Session first.
        await new Promise<void>(resolve => { this.after(0, resolve) })
        if (this.takenOver(ticketId) && this.host.backend.get(workerSessionId(ticketId)) === handle) await handle.close({ graceMs: TAKEOVER_CLOSE_MS })
      } catch { /* The Session ended meanwhile. */ } finally { this.releasing.delete(ticketId) }
    })())
  }
  /** Queues what a takeover held: the launch of a pending Assignment, or the Inputs waiting for a running one. */
  private release(ticketId: string): void {
    const ticket = this.host.store.tickets.get(ticketId)
    if (!ticket || !liveTicket(ticket)) return
    const running = runningAssignment(ticket), latest = latestAssignment(ticket)
    if (running) { if (ticket.undelivered.length) this.deliver(ticket, running) }
    else if (latest?.state === 'pending' && !waitsForPerson(ticket)) this.start(ticket, latest)
  }
  /** Number of open tickets whose worker holds a worker slot: its turn runs, or its background tasks still run after its turn ended. */
  activeCount(): number { return this.host.store.tickets.open().filter(ticket => this.running(ticket)).length }
  /** Whether a ticket's worker holds a worker slot: its turn runs, or its background tasks do after its turn ended. */
  private running(ticket: Ticket): boolean {
    if (!runningAssignment(ticket)) return false
    return this.host.backend.get(workerSessionId(ticket.id))?.status() === 'running' || this.settling.has(ticket.id)
  }
  /** Marks a ticket failed after its launch fails; the ticket waits until new human input or an explicit retry arrives. */
  private launchFailed(ticketId: string, assignmentId: string, error: unknown): void {
    const ticket = this.host.store.tickets.get(ticketId)
    if (!ticket || !liveTicket(ticket) || latestAssignment(ticket)?.id !== assignmentId) return
    this.failed(ticketId, String(error))
  }
  /** Records a `failed` report on the ticket and relays the failure to the main Session in one transaction. */
  private failed(ticketId: string, summary: string): void {
    this.host.store.atomic(() => {
      const updated = this.host.engine.report(ticketId, { state: 'failed', summary })
      this.relay(resultRelay(updated, 'failed', summary))
    })
  }
  private relay({ id, text }: { id: string; text: string }): void { this.host.sessions.relay(id, text) }
  private async launch(ticket: Ticket, assignment: Assignment): Promise<void> {
    const current = () => {
      if (this.host.closing()) throw new Error('claude-superagent is stopping')
      if (this.host.paused()) throw new Later('Processing is paused')
      if (this.host.sessions.hold.active()) throw new Later('The usage limit holds launches')
      // Preparing can take minutes; a takeover meanwhile keeps the Assignment pending, and releasing it launches the Assignment.
      if (this.takenOver(ticket.id)) throw new Later('A person took the Session over')
      const stored = this.host.store.tickets.get(ticket.id)
      return !!stored && liveTicket(stored) && latestAssignment(stored)?.id === assignment.id
    }
    const source = sourceTrigger(this.host, ticket)
    const workspace = ticket.execution?.directory ?? ''
    if (!current()) return
    // Prepare the workspace directory once; an existing directory counts as already prepared, including worktrees created before `prepare` commands existed.
    if (!await stat(workspace).then(() => true, () => false)) {
      await this.prepareDirectory(ticket)
      if (!current()) return
    }
    if (!current()) return
    const sessionId = workerSessionId(ticket.id)
    await this.host.sessions.ensure(sessionId, workspace, ticket.title, 'worker')
    if (!current()) return
    // The background work of the Assignment this one replaces stops first, so its end does not clear this one's message.
    await this.stopped(ticket.id)
    if (!current()) return
    // The first message holds the assignment and the source Trigger; a later Assignment's says only what is new, unless the
    // Session lost the first, such as when someone deleted it.
    const first = `assignment:${ticket.id}`
    const later = ticket.assignments.length > 1
    const told = later && await this.host.sessions.holds(sessionId, first)
    if (!current()) return
    const retried = ticket.assignments.at(-2)?.endedReason === 'retried' ? { note: RETRIED } : {}
    const assignmentText = ticket.execution?.assignment ?? ''
    const { text: brief, chars, read } = capped(assignmentText, ASSIGNMENT_CHARS, `ticket/${ticket.id}/assignment`)
    const card = told || !source ? undefined : await this.triggerCard(ticket, source.id)
    if (!current()) return
    const batch = told ? [] : batchOf(this.host, ticket).map(batchLine)
    const text = told ? JSON.stringify({ ticket_id: ticket.id, assignment: ticket.assignments.length, ...retried })
      : JSON.stringify({ ticket_id: ticket.id, title: ticket.title, ...(brief ? { assignment: brief } : {}),
        ...(read ? { assignment_chars: chars, assignment_read: read } : {}), ...(card ? { trigger: card } : {}),
        ...(batch.length ? { batch } : {}), ...retried })
    const requestId = later ? `assignment:${ticket.id}:${assignment.id}` : first
    await this.host.sessions.prompt(sessionId, requestId, text, 'queue',
      () => { if (!current()) throw new Error('Launch authorization changed before worker delivery') },
      () => { this.host.engine.assignmentStarted(ticket.id, assignment.id) })
    this.host.engine.assignmentStarted(ticket.id, assignment.id)
  }
  /** Subscribes to the backend's events for worker sessions. Call once at startup. */
  install(): void {
    this.disposers.push(this.host.backend.on(event => { this.onEvent(event) }))
    this.disposers.push(this.host.sessions.hold.onChange(ended => { if (ended) this.resumeHeld(ended) }))
  }
  private onEvent(event: BackendEvent): void {
    const ticketId = ticketOfSession(event.key)
    if (ticketId === undefined) return
    if (event.type === 'turn-started') { this.turning.add(ticketId); this.settling.get(ticketId)?.abort(); return }
    if (event.type === 'consumed') {
      if (event.uuids.some(uuid => !this.host.sessions.sentByHost(event.key, uuid))) this.personal.set(ticketId, now())
      this.consumed(ticketId, event.uuids); return
    }
    if (event.type === 'exited') {
      // An idle close keeps the session's directories for the next turn; the process of an ended Ticket's Session takes them along (R3-3).
      const owner = this.host.store.tickets.get(ticketId)
      if (owner && !liveTicket(owner)) void this.background(this.host.backend.discard(event.key))
    }
    if (event.type === 'turn-ended') this.turning.delete(ticketId)
    const cut = event.type === 'exited' && this.turning.delete(ticketId)
    // What the process was sent and never took, such as an Input written just before it ended, is not in the Session it resumes.
    const lost = event.type === 'exited' ? this.host.sessions.unconsumed(event.key) : []
    if (event.type !== 'turn-ended' && !(event.type === 'exited' && (event.error || lost.length))) return
    const ticket = this.host.store.tickets.get(ticketId)
    const assignment = ticket && runningAssignment(ticket)
    if (!ticket || !assignment || !liveTicket(ticket) || this.host.closing()) return
    if (event.type === 'exited') {
      const error = event.error
      // A process that ends outside a turn cut no work, and the next delivery resumes its Session: there is no turn to go on with,
      // only what it was sent and never took, which goes again, a bounded number of times in a row.
      if ((!error || error.class === 'transient') && !cut) {
        if (!lost.length) return
        if (this.retries(assignment.id, true)) this.goOn(ticket.id, assignment.id, lost, 0)
        else this.failure(ticket, assignment, 'permanent', error?.message ?? 'The worker\'s Session kept ending before it took its messages')
        return
      }
      if (error) this.failure(ticket, assignment, error.class, error.message, error.resetsAt, lost)
      return
    }
    const { result } = event
    // A turn that failed goes on after its backoff, or fails the Ticket; either way the idle that follows looks afresh.
    if (result.isError || result.subtype.startsWith('error_')) {
      const message = [...result.errors ?? [], result.text ?? ''].join('\n').trim() || result.subtype
      // The assistant error and status tell a rate limit apart, which turns into a budget hold once its retries are spent.
      const verdict = classify({ kind: 'result', subtype: result.subtype, isError: true, message, hostInterrupted: result.interrupted === true,
        ...result.assistantError ? { assistantError: result.assistantError } : {}, ...result.status !== undefined ? { status: result.status } : {} },
        { rateLimitRetries: this.transient.get(assignment.id) ?? 0 })
      if (verdict) this.failure(ticket, assignment, verdict.class, message)
    }
    const handle = this.host.backend.get(event.key)
    if (handle && !this.idling.has(ticketId)) {
      this.idling.add(ticketId)
      void this.background(this.workerIdle(ticket, assignment, handle))
    }
  }
  /** A failure of a worker's turn or process: retried when transient, held when it is a budget limit, otherwise the Ticket fails. */
  private failure(ticket: Ticket, assignment: Assignment, kind: 'retrying' | 'transient' | 'budget-hold' | 'permanent', message: string,
    resetsAt?: string, lost: readonly Message[] = []): void {
    // The backend retries by itself.
    if (kind === 'retrying') return
    if (kind === 'budget-hold') { this.holdBack(ticket, assignment, resetsAt, lost); return }
    if (kind === 'transient' && this.retries(assignment.id, true)) { this.resumeAfter(ticket.id, assignment.id, message, lost); return }
    this.transient.delete(assignment.id)
    void this.background(Promise.resolve().then(() => { this.failed(ticket.id, message) }))
  }
  /** The Inputs a message of the host carries, which its worker reads once the Session took the message into its history. */
  private consumed(ticketId: string, uuids: readonly string[]): void {
    if (this.host.closing()) return
    void this.background(Promise.resolve().then(() => {
      const read = this.host.store.tickets.get(ticketId)?.inputs.filter(input => input.kind === 'trigger' && !input.readAt
        && uuids.includes(this.host.sessions.promptedId(workerSessionId(ticketId), input.id))).map(input => input.id) ?? []
      if (read.length) this.host.engine.inputsRead(ticketId, read)
    }))
  }
  /** Unsubscribes from host agent events and clears any pending transient-retry timers. */
  dispose(): void {
    for (const dispose of this.disposers.splice(0)) dispose()
    for (const timer of this.timers) clearTimeout(timer)
    this.timers.clear()
  }
  /**
   * Reconciles running and pending assignments across open tickets after a host restart: notifies Engine of interrupted
   * running assignments and re-queues pending launches (which earlier versions may have kept outside the effect queue),
   * while failed launches (`waitsForPerson`) wait for a person's message or a retry.
   */
  resume(): void {
    // Launch pending tickets oldest first (in acceptance order).
    for (const ticket of this.host.store.tickets.open().sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
      const running = runningAssignment(ticket), latest = latestAssignment(ticket)
      if (running) {
        // A session of this process that is still open, with its tasks, stops first; a later delivery resumes it.
        const handle = this.host.backend.get(workerSessionId(ticket.id))
        if (handle) this.track(ticket.id, handle.interrupt().catch(() => {}).then(() => stopBackground(handle)))
        this.host.engine.assignmentInterrupted(ticket.id, running.id)
      }
      else if (latest?.state === 'pending' && !waitsForPerson(ticket)) this.start(ticket, latest)
    }
  }
  /** Runs background worker event handling and updates the `worker` health entry on failure or recovery. */
  private background(work: Promise<void>): Promise<void> {
    const { health } = this.host
    return work.then(() => { if (health.get()?.state === 'error') health.set({ state: 'ready', detail: 'Worker events are handled', at: now() }) },
      (error: unknown) => { health.set({ state: 'error', detail: String(error), at: now() }) })
  }
  /**
   * Checks whether a failure is `passing` with retry attempts remaining under `key`, mutating `this.transient`:
   * increments the attempt counter and returns `true` when retrying, or deletes `key` from `this.transient` and returns `false` when not passing or out of tries.
   */
  private retries(key: string, passing: boolean): boolean {
    const tries = this.transient.get(key) ?? 0
    if (!passing || tries >= TRANSIENT_TRIES) { this.transient.delete(key); return false }
    this.transient.set(key, tries + 1)
    return true
  }
  /** Schedules a worker turn retry with exponential backoff after a transient provider or network error. */
  private resumeAfter(ticketId: string, assignmentId: string, error: unknown, lost: readonly Message[]): void {
    const tries = this.transient.get(assignmentId)!
    const text = `Your last turn failed for a passing reason (${String(error).slice(0, 200)}). Continue the assignment where it stopped.`
    this.goOn(ticketId, assignmentId, [...lost, { requestId: `retry:${assignmentId}:${tries}`, text, mode: 'queue' }], TRANSIENT_BACKOFF_MS * 2 ** (tries - 1))
  }
  /**
   * Sends a worker `messages` in order, such as what its ended process never took and a word to continue the turn a failure cut,
   * after `delayMs`, once processing runs and a wake slot is free.
   */
  private goOn(ticketId: string, assignmentId: string, messages: readonly Message[], delayMs: number): void {
    this.resuming.add(assignmentId)
    const go = () => {
      if (this.host.closing()) return
      const ticket = this.host.store.tickets.get(ticketId)
      if (!ticket || !liveTicket(ticket) || runningAssignment(ticket)?.id !== assignmentId) { this.resuming.delete(assignmentId); return }
      // Wait while processing is paused or held, or no wake slot is free.
      if (this.holding() || this.takenOver(ticketId)) { this.after(SLOT_WAIT_MS, go); return }
      const sessionId = workerSessionId(ticketId)
      const waking = !this.running(ticket)
      try { if (waking) this.slots.reserve(ticketId, 'wake') } catch (failure) {
        if (!(failure instanceof Later)) throw failure
        this.after(SLOT_WAIT_MS, go); return
      }
      // A session that exited with the failure starts again, resuming its conversation.
      const sent = Promise.resolve(this.host.backend.get(sessionId) ? undefined
        : this.host.sessions.ensure(sessionId, ticket.execution?.directory ?? '', ticket.title, 'worker'))
        .then(async () => { for (const message of messages) await this.host.sessions.prompt(sessionId, message.requestId, message.text, message.mode) })
      void this.background(sent.finally(() => { if (waking) this.slots.free(ticketId); this.resuming.delete(assignmentId) })
        .catch(failure => {
          // A pause, takeover or usage limit hold that began meanwhile holds the message; it goes once that ends.
          if (failure instanceof Later) { this.resuming.add(assignmentId); this.after(SLOT_WAIT_MS, go) }
          else this.failed(ticketId, String(failure))
        }))
    }
    this.after(delayMs, go)
  }
  /** Whether launches, deliveries and continuations wait: processing is paused, or the usage limit holds all Claude work. */
  private holding(): boolean { return this.host.paused() || this.host.sessions.hold.active() }
  /**
   * A worker the usage limit stopped (a budget hold) holds all Claude work until the limit resets, and is told to continue then; its
   * Ticket does not fail. Its Assignment counts as resuming meanwhile, so the idle that may follow reports nothing.
   */
  private holdBack(ticket: Ticket, assignment: Assignment, resetsAt: string | undefined, lost: readonly Message[]): void {
    this.host.sessions.hold.start(resetsAt)
    this.held.set(assignment.id, { ticketId: ticket.id, lost: [...this.held.get(assignment.id)?.lost ?? [], ...lost] })
    this.resuming.add(assignment.id)
  }
  /** Tells the workers the usage limit stopped to continue, once it reset at `ended`. */
  private resumeHeld(ended: string): void {
    const text = 'Your last turn was stopped because the subscription usage limit was reached. The limit has reset: continue the assignment where it stopped.'
    for (const [assignmentId, { ticketId, lost }] of [...this.held]) {
      this.held.delete(assignmentId)
      this.goOn(ticketId, assignmentId, [...lost, { requestId: `limit-reset:${assignmentId}:${ended}`, text, mode: 'queue' }], 0)
    }
  }
  /** Schedules `then` to run after `ms` milliseconds unless `dispose()` is called first. */
  private after(ms: number, then: () => void): void {
    const timer = setTimeout(() => { this.timers.delete(timer); then() }, ms)
    timer.unref?.()
    this.timers.add(timer)
  }
  /**
   * A worker that handed off to a person frees its slot: its subagents stop, and its other tasks, such as a server for the
   * person, are left to the person until the Assignment ends. They hold no slot and run past any limit. The backend cannot keep
   * their end from waking the worker; that turn runs without a slot and its idle ends in this branch again.
   */
  private handOff(ticketId: string, handle: SessionHandle): void {
    const left = this.left.get(ticketId) ?? new Set<string>()
    this.left.set(ticketId, left)
    const tasks = runningTasks(handle, left)
    const agents = tasks.filter(task => task.kind === 'local_agent')
    for (const task of tasks) if (task.kind !== 'local_agent') left.add(task.id)
    // A backend that cannot stop one task keeps the subagents: closing the session would end the jobs left to the person.
    if (agents.length) this.track(ticketId, stopTasks(handle, agents, false))
  }
  private async workerIdle(ticket: Ticket, idle: Assignment, handle: SessionHandle): Promise<void> {
    try { await handle.whenIdle() } catch { return } finally { this.idling.delete(ticket.id) }
    // A turn that failed for a passing reason goes on after its backoff, which is no end of the turn.
    if (this.resuming.has(idle.id) || handle.status() !== 'idle') return
    // A turn that ended as turns do starts the count of passing failures again.
    this.transient.delete(idle.id)
    // The ticket while the Assignment that went idle runs it.
    const live = () => {
      const stored = this.host.store.tickets.get(ticket.id)
      return stored && liveTicket(stored) && runningAssignment(stored)?.id === idle.id ? stored : undefined
    }
    // A worker whose last word was its result, a question for a person, or a blocked or failed report handed off to a person;
    // an Input delivered after its result or question is new work.
    const handedOff = (stored: Ticket) => {
      const assignment = runningAssignment(stored), report = assignment?.report
      const since = !!assignment?.deliveredAt && !!report && assignment.deliveredAt >= report.at
      return ((report?.state === 'ready' || !!stored.attention) && !since) || waitsForPerson(stored)
    }
    const before = live()
    if (!before || this.host.closing()) return
    // A turn a person started in the Session after the worker's last report is the person's work, whose background work goes on
    // as any turn's does (docs/003); a report the worker makes in that turn hands off again.
    const report = runningAssignment(before)?.report, person = this.personal.get(ticket.id)
    // The worker read what reached it before a turn that ended: one it handed off with, or one whose background work ended.
    if (handedOff(before) && !(report && person && person > report.at)) {
      this.host.engine.turnEnded(ticket.id, idle.id)
      this.handOff(ticket.id, handle)
      return
    }
    // Its turn ends once nothing runs for it in the background, which holds its slot meanwhile: at most for the limit from
    // this idle, and until the worker runs again or the Assignment ends.
    this.settling.get(ticket.id)?.abort()
    const look = new AbortController(), limit = new AbortController()
    this.settling.set(ticket.id, look)
    const timer = setTimeout(() => { limit.abort() }, BACKGROUND_LIMIT_MS)
    timer.unref?.()
    let quiet: boolean
    const left = this.left.get(ticket.id)
    try { quiet = await untilQuiet(this.host.backend, handle, AbortSignal.any([this.host.lifetime, look.signal, limit.signal]), left) }
    finally { clearTimeout(timer); if (this.settling.get(ticket.id) === look) this.settling.delete(ticket.id) }
    const current = live()
    if (this.host.closing() || look.signal.aborted || (!quiet && !limit.signal.aborted) || !current || this.resuming.has(idle.id)) return
    if (quiet) this.host.engine.turnEnded(ticket.id, idle.id)
    let stopped = ''
    if (!quiet) {
      // Its shell jobs that ran past the limit are stopped, which the worker is told at its next turn; its subagents go on
      // (docs/003). A backend that cannot stop one task closes the session instead, which ends the subagents too; a later
      // delivery resumes it.
      const minutes = BACKGROUND_LIMIT_MS / 60_000
      const tasks = runningTasks(handle, left)
      const jobs = tasks.filter(task => task.kind !== 'local_agent'), agents = tasks.filter(task => task.kind === 'local_agent')
      const names = (list: readonly { name: string }[]) => list.map(task => task.name).join(', ')
      const how = jobs.length ? await stopTasks(handle, jobs, true) : 'stopped'
      if (how === 'closed') {
        stopped = `Background tasks ran ${minutes} minutes after the worker's turn ended. The backend could not stop a single task, so `
          + `the worker's session was closed, which stopped all of them: ${names(tasks)}.`
      } else {
        if (jobs.length) {
          const note = `Your background tasks ran ${minutes} minutes after your turn ended and were stopped: ${names(jobs)}.`
          void this.background(this.host.sessions.prompt(workerSessionId(ticket.id), `killed:${jobs.map(task => task.name).join(',')}`, note,
            { inject: 'Background tasks stopped' }))
        }
        stopped = [jobs.length ? `Background tasks ran ${minutes} minutes after the worker's turn ended and were stopped: ${names(jobs)}.` : '',
          agents.length ? `Subagents still ran ${minutes} minutes after the worker's turn ended and go on: ${names(agents)}.` : ''].filter(Boolean).join(' ')
      }
    }
    // The worker may have reported while its turn ended; a blocked or failed report a person's message has lifted is stale.
    const again = live()
    if (!again || handedOff(again)) return
    const text = handle.lastAssistantText().trim()
    const said = [text, stopped].filter(Boolean).join('\n\n')
    this.host.store.atomic(() => {
      const before = latestReport(again)?.summary ?? ''
      const updated = this.host.engine.report(ticket.id, { state: 'waiting', summary: said || before })
      // A quiet final after orchestrator_report is not a new status or an empty handoff.
      if (said) this.relay(resultRelay(updated, 'waiting', said))
      else if (!before.trim()) {
        this.relay(resultRelay(updated, 'waiting', 'Worker ended without a status report. Use orchestrator_ticket_request_status to request one.'))
      }
    })
  }
}
