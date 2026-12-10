/** Projects which sessions are waiting on the model API's own retries, and holds all Claude work while the usage limit is reached. */
import type { BackendEvent } from '../backend/types.ts'

/** What a session waiting on the model API shows: how often it retried and for how long, never the provider's error text. */
export interface ModelRetryStatus { sessionId: string; provider: string; reason: string; attempts: number; since: string; lastAt: string }
type State = { attempts: number; status: ModelRetryStatus }
/** `rate_limit`, `overloaded`, `server_error` and the like; any other text (which may carry a body) shows as `unknown`. */
const REASON = /^[a-z][a-z0-9_]{0,39}$/

/**
 * Tracks which managed sessions are currently retrying the model API, from `api-retry` backend events.
 * `Sessions` feeds backend events into it and mirrors the aggregated state into the `models` health entry, while `resources` and
 * views attach per-session retry status to ticket cards. A session leaves it when the model answers or the turn or process ends.
 */
export class RetryHealth {
  private readonly sessions = new Map<string, State>()
  constructor(private readonly now: () => Date = () => new Date()) {}

  /** Clears `sessionKey`'s retry status. */
  clear(sessionKey: string): void { this.sessions.delete(sessionKey) }

  get(sessionKey: string): ModelRetryStatus | undefined {
    const status = this.sessions.get(sessionKey)?.status
    return status ? { ...status } : undefined
  }

  list(): ModelRetryStatus[] { return [...this.sessions.values()].map(state => ({ ...state.status })) }

  /** Applies a backend event; the ones that are not about retries or the end of a wait are ignored. */
  observe(event: BackendEvent): void {
    switch (event.type) {
      case 'api-retry': {
        if (!Number.isSafeInteger(event.attempt) || event.attempt < 1) return
        const previous = this.sessions.get(event.key)
        // A repeated or older attempt does not replace a newer one.
        if (previous && event.attempt <= previous.attempts) return
        const at = this.now().toISOString()
        const reason = REASON.test(event.error) ? event.error : 'unknown'
        this.sessions.set(event.key, { attempts: event.attempt, status: { sessionId: event.key, provider: 'anthropic', reason, attempts: event.attempt,
          since: previous?.status.since ?? at, lastAt: at } })
        return
      }
      case 'assistant-text': case 'turn-started': case 'turn-ended': case 'exited':
        this.sessions.delete(event.key)
    }
  }
}

/** How long work waits when a usage limit gives no reset time. */
export const USAGE_HOLD_FALLBACK_MS = 15 * 60_000
/** The shortest hold, so a reset time already past does not start sessions straight into the same limit again. */
const USAGE_HOLD_MIN_MS = 60_000
/** Longest delay `setTimeout` takes; a later end is re-armed when it fires. */
const MAX_TIMER_MS = 2 ** 31 - 1

/**
 * The host-wide hold after a session hit the subscription's usage limit (a budget hold, PORT-PLAN 3.5): until the limit resets, no
 * launch, Input delivery or relay starts a session, which would only hit the limit again. `Sessions` owns it (it reports it on the
 * `models` health entry and holds relays); `ClaudeExecutor` holds launches and deliveries and resumes the workers it stopped.
 */
export class BudgetHold {
  private until: number | undefined
  private cancel: (() => void) | undefined
  private readonly listeners = new Set<(ended: string | undefined) => void>()
  constructor(private readonly now: () => number = () => Date.now(),
    private readonly schedule: (run: () => void, ms: number) => () => void = (run, ms) => {
      const timer = setTimeout(run, ms)
      timer.unref?.()
      return () => { clearTimeout(timer) }
    }) {}
  active(): boolean { return this.until !== undefined }
  /** When the hold ends (ISO), or undefined when none is on. */
  endsAt(): string | undefined { return this.until === undefined ? undefined : new Date(this.until).toISOString() }
  /** Holds work until `resetsAt` (ISO), or for `USAGE_HOLD_FALLBACK_MS` when it is absent or unreadable; a later reset extends a hold. */
  start(resetsAt?: string): void {
    const now = this.now(), parsed = resetsAt === undefined ? NaN : Date.parse(resetsAt)
    const until = Math.max(Number.isFinite(parsed) ? parsed : now + USAGE_HOLD_FALLBACK_MS, now + USAGE_HOLD_MIN_MS)
    if (this.until !== undefined && until <= this.until) return
    this.until = until
    this.arm()
    this.notify(undefined)
  }
  /** Holds work until `until` (ISO), a hold saved before a restart, unless that instant has passed meanwhile. */
  restore(until: string): void { if (Date.parse(until) > this.now()) this.start(until) }
  /** Calls `listener` when the hold starts or extends (with undefined) and when it ends (with the instant it ended at). */
  onChange(listener: (ended: string | undefined) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  dispose(): void {
    this.cancel?.()
    this.cancel = undefined
    this.listeners.clear()
  }
  private arm(): void {
    this.cancel?.()
    this.cancel = this.schedule(() => { this.expire() }, Math.min(MAX_TIMER_MS, Math.max(0, this.until! - this.now())))
  }
  private expire(): void {
    this.cancel = undefined
    if (this.until === undefined) return
    if (this.until > this.now()) { this.arm(); return }
    const ended = this.endsAt()
    this.until = undefined
    this.notify(ended)
  }
  private notify(ended: string | undefined): void { for (const listener of [...this.listeners]) listener(ended) }
}
