/** Classifies Claude failure signals (PORT-PLAN 3.5) into how the host must react. */
import type { BackendError, ErrorClass } from './types.ts'

/** A signal observed on the backend's output, before classification. */
export type ErrorSignal =
  | { kind: 'api-retry'; error: string; status: number | null }
  /** W0 #9: a `rate_limit_event` frame whose `status` is `rejected` (its real shape is not reproduced; `resetsAt` is epoch seconds in the frame). */
  | { kind: 'usage-limit'; resetsAt?: string }
  /** `hostInterrupted`: the host asked for the turn to end (an interrupt, a stop or a close) before this result came. */
  | { kind: 'result'; subtype: string; isError: boolean; assistantError?: string; status?: number | null; message?: string; hostInterrupted?: boolean }
  | { kind: 'exit'; code: number | null; signal: string | null; spawnError?: string; gotResult: boolean }
export interface Classification {
  class: ErrorClass
  reason: string
}
/** How many `rate_limit` results are retried as transient before the host treats them as an exhausted budget. */
export const RATE_LIMIT_RETRIES = 3
const PERMANENT_ERRORS = new Set(['authentication_failed', 'oauth_org_not_allowed', 'billing_error', 'account_on_hold', 'model_not_found', 'invalid_request'])
const TRANSIENT_ERRORS = new Set(['overloaded', 'server_error'])
const PERMANENT_SUBTYPES = new Set(['error_max_turns', 'error_max_budget_usd'])
/**
 * `error_during_execution` is what an interrupted turn ends with, with `api_error_status: null` (W0 #6 recordings): when the host asked
 * for that, retrying would redo work it cancelled on purpose. The CLI also writes it for a known startup failure and an auto-mode abort
 * (2.1.341 bundle text, settings docs), which the host did not ask for: those are passing, under the retry cap. One that carries a model
 * API status or assistant error is classified by those, like any other failed result.
 */
const INTERRUPTED = 'error_during_execution'
const SPAWN_FAILURES = new Set(['ENOENT', 'EACCES', 'ENOEXEC', 'EPERM'])
const PASSING = new RegExp(['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EAI_AGAIN', 'ENOTFOUND', 'EPIPE', 'UND_ERR', 'socket hang up', 'fetch failed',
  'network error', 'overloaded', 'rate limit', '\\b(?:408|429|50[0-4])\\b'].join('|'), 'i')
const transientStatus = (status: number | null | undefined): boolean => typeof status === 'number' && (status === 408 || status === 429 || status >= 500)

/**
 * Classifies a signal, or returns undefined when it is not a failure (a successful result, a clean exit after a result).
 * `rateLimitRetries` counts the `rate_limit` results already retried for the current turn.
 */
export function classify(signal: ErrorSignal, context: { rateLimitRetries?: number } = {}): Classification | undefined {
  switch (signal.kind) {
    case 'api-retry': return { class: 'retrying', reason: `the backend is retrying (${signal.error})` }
    case 'usage-limit': return { class: 'budget-hold', reason: signal.resetsAt ? `usage limit reached until ${signal.resetsAt}` : 'usage limit reached' }
    case 'exit': {
      if (signal.spawnError && SPAWN_FAILURES.has(signal.spawnError)) return { class: 'permanent', reason: `the process could not be started (${signal.spawnError})` }
      if (signal.gotResult) return undefined
      return { class: 'transient', reason: `the process ended without a result (code ${signal.code ?? 'none'}, signal ${signal.signal ?? 'none'})` }
    }
    case 'result': {
      if (!signal.isError && !PERMANENT_SUBTYPES.has(signal.subtype) && signal.subtype !== INTERRUPTED) return undefined
      if (PERMANENT_SUBTYPES.has(signal.subtype)) return { class: 'permanent', reason: signal.subtype }
      const error = signal.assistantError
      if (signal.subtype === INTERRUPTED && !error && signal.hostInterrupted) return { class: 'permanent', reason: signal.subtype }
      if (signal.subtype === INTERRUPTED && !error && typeof signal.status !== 'number') return { class: 'transient', reason: `${signal.subtype} the host did not ask for` }
      if (error && PERMANENT_ERRORS.has(error)) return { class: 'permanent', reason: error }
      if (error === 'rate_limit' || signal.status === 429) {
        return (context.rateLimitRetries ?? 0) >= RATE_LIMIT_RETRIES
          ? { class: 'budget-hold', reason: `rate_limit persisted after ${RATE_LIMIT_RETRIES} retries` }
          : { class: 'transient', reason: 'rate_limit' }
      }
      if (error && TRANSIENT_ERRORS.has(error)) return { class: 'transient', reason: error }
      if (transientStatus(signal.status)) return { class: 'transient', reason: `HTTP ${signal.status}` }
      if (signal.message && PASSING.test(signal.message)) return { class: 'transient', reason: 'network or provider error in the message' }
      return { class: 'permanent', reason: error ?? signal.subtype }
    }
  }
}
/** Builds the `BackendError` carried by an `exited` event; undefined when the signal is not a failure. */
export function toBackendError(signal: ErrorSignal, message: string, context?: { rateLimitRetries?: number }): BackendError | undefined {
  const classification = classify(signal, context)
  if (!classification) return undefined
  const status = signal.kind === 'result' || signal.kind === 'api-retry' ? signal.status : undefined
  return { class: classification.class, message, ...(signal.kind === 'exit' && signal.spawnError ? { code: signal.spawnError } : {}),
    ...(status !== undefined ? { status } : {}) }
}
