/** Projects which sessions are waiting on the model API's own retries, from the backend's `api-retry` events. */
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
