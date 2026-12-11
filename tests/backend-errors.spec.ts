/** One test per row of PORT-PLAN 3.5, plus the ids and host-tools helpers that share the backend contract. */
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { RATE_LIMIT_RETRIES, classify, toBackendError } from '../src/backend/errors.ts'
import { listTools, mcpToolName, parseArgs, toJsonSchema, toRawShape } from '../src/backend/host-tools.ts'
import { isUuid, messageUuid, sessionUuid, uuidV5 } from '../src/backend/ids.ts'
import type { HostTool } from '../src/backend/types.ts'

describe('error classification (PORT-PLAN 3.5)', () => {
  it('row 1: system/api_retry is a retry in progress, whatever its error', () => {
    for (const error of ['rate_limit', 'overloaded', 'server_error', 'unknown']) {
      expect(classify({ kind: 'api-retry', error, status: null })?.class).toBe('retrying')
    }
  })
  it('row 2: an errored result with rate_limit, overloaded, server_error or a 408/429/5xx status is transient', () => {
    for (const assistantError of ['rate_limit', 'overloaded', 'server_error']) {
      expect(classify({ kind: 'result', subtype: 'success', isError: true, assistantError })?.class).toBe('transient')
    }
    for (const status of [408, 429, 500, 502, 503, 529]) {
      expect(classify({ kind: 'result', subtype: 'success', isError: true, status })?.class).toBe('transient')
    }
    expect(classify({ kind: 'result', subtype: 'success', isError: true, message: 'fetch failed: ECONNRESET' })?.class).toBe('transient')
    expect(classify({ kind: 'result', subtype: 'success', isError: true, status: 404 })?.class).toBe('permanent')
  })
  it('row 3: a usage limit is a budget hold, and rate_limit becomes one after the retries are spent', () => {
    expect(classify({ kind: 'usage-limit', resetsAt: '2026-12-11T00:00:00+09:00' })).toMatchObject({ class: 'budget-hold' })
    const limited = { kind: 'result', subtype: 'success', isError: true, assistantError: 'rate_limit' } as const
    expect(classify(limited, { rateLimitRetries: RATE_LIMIT_RETRIES - 1 })?.class).toBe('transient')
    expect(classify(limited, { rateLimitRetries: RATE_LIMIT_RETRIES })?.class).toBe('budget-hold')
  })
  it('row 4: authentication, org, billing, hold, model and request errors are permanent, even with a transient-looking status', () => {
    for (const assistantError of ['authentication_failed', 'oauth_org_not_allowed', 'billing_error', 'account_on_hold', 'model_not_found', 'invalid_request']) {
      expect(classify({ kind: 'result', subtype: 'success', isError: true, assistantError, status: 500 })?.class).toBe('permanent')
    }
  })
  it('row 5: a process that ends without a result is transient, or permanent when it never started', () => {
    expect(classify({ kind: 'exit', code: 1, signal: null, gotResult: false })?.class).toBe('transient')
    expect(classify({ kind: 'exit', code: null, signal: 'SIGKILL', gotResult: false })?.class).toBe('transient')
    for (const spawnError of ['ENOENT', 'EACCES']) {
      expect(classify({ kind: 'exit', code: null, signal: null, spawnError, gotResult: false })?.class).toBe('permanent')
    }
    expect(classify({ kind: 'exit', code: 0, signal: null, gotResult: true })).toBeUndefined()
  })
  it('row 6: error_max_turns and error_max_budget_usd are permanent', () => {
    for (const subtype of ['error_max_turns', 'error_max_budget_usd']) {
      expect(classify({ kind: 'result', subtype, isError: true })?.class).toBe('permanent')
    }
  })
  it('W0 #6: a turn the host interrupted (error_during_execution, api_error_status null) is not retried, even when its message looks like a network error', () => {
    expect(classify({ kind: 'result', subtype: 'error_during_execution', isError: true, hostInterrupted: true })).toMatchObject({ class: 'permanent', reason: 'error_during_execution' })
    expect(classify({ kind: 'result', subtype: 'error_during_execution', isError: true, status: null, hostInterrupted: true })?.class).toBe('permanent')
    expect(classify({ kind: 'result', subtype: 'error_during_execution', isError: true, message: 'fetch failed ECONNRESET', hostInterrupted: true })?.class).toBe('permanent')
    expect(classify({ kind: 'result', subtype: 'error_during_execution', isError: true, status: 400, hostInterrupted: true })?.class).toBe('permanent')
  })
  it('E-1: an error_during_execution the host did not ask for, with no status or assistant error, is passing, so the retry cap applies', () => {
    expect(classify({ kind: 'result', subtype: 'error_during_execution', isError: true })).toMatchObject({ class: 'transient' })
    expect(classify({ kind: 'result', subtype: 'error_during_execution', isError: true, status: null, hostInterrupted: false })?.class).toBe('transient')
    // A model API status the turn carries still decides, as for any other failed result.
    expect(classify({ kind: 'result', subtype: 'error_during_execution', isError: true, status: 400 })?.class).toBe('permanent')
  })
  it('classifies an error_during_execution that carries a model API failure by its status or assistant error, as other results (the CLI also uses the subtype for startup failures)', () => {
    expect(classify({ kind: 'result', subtype: 'error_during_execution', isError: true, status: 503 })).toMatchObject({ class: 'transient', reason: 'HTTP 503' })
    expect(classify({ kind: 'result', subtype: 'error_during_execution', isError: true, assistantError: 'overloaded' })?.class).toBe('transient')
    expect(classify({ kind: 'result', subtype: 'error_during_execution', isError: true, status: 429 })?.class).toBe('transient')
    expect(classify({ kind: 'result', subtype: 'error_during_execution', isError: true, status: 429 }, { rateLimitRetries: 3 })?.class).toBe('budget-hold')
    expect(classify({ kind: 'result', subtype: 'error_during_execution', isError: true, assistantError: 'authentication_failed', status: 401 })?.class).toBe('permanent')
  })
  it('does not classify a successful result as a failure', () => {
    expect(classify({ kind: 'result', subtype: 'success', isError: false })).toBeUndefined()
    expect(toBackendError({ kind: 'result', subtype: 'success', isError: false }, 'fine')).toBeUndefined()
  })
  it('builds the error an exited event carries', () => {
    expect(toBackendError({ kind: 'exit', code: null, signal: null, spawnError: 'ENOENT', gotResult: false }, 'no claude'))
      .toEqual({ class: 'permanent', message: 'no claude', code: 'ENOENT' })
  })
})

describe('ids', () => {
  it('matches the RFC 4122 v5 reference vector', () => {
    expect(uuidV5('www.example.com', '6ba7b810-9dad-11d1-80b4-00c04fd430c8')).toBe('2ed6657d-e927-568b-95e1-2665a8aea6a2')
  })
  it('is deterministic, versioned and distinct per input', () => {
    expect(sessionUuid('worker-t1')).toBe(sessionUuid('worker-t1'))
    expect(isUuid(sessionUuid('worker-t1'))).toBe(true)
    expect(sessionUuid('worker-t1')).not.toBe(sessionUuid('worker-t2'))
    expect(messageUuid('worker-t1', 'r1')).toBe(messageUuid('worker-t1', 'r1'))
    expect(messageUuid('worker-t1', 'r1')).not.toBe(messageUuid('worker-t1', 'r2'))
    expect(messageUuid('a', 'b\nc')).not.toBe(messageUuid('a\nb', 'c'))
    expect(sessionUuid('x')[14]).toBe('5')
  })
  it('rejects a namespace that is not a uuid', () => { expect(() => uuidV5('x', 'nope')).toThrow() })
})

describe('host tools', () => {
  const tool: HostTool = { name: 'orchestrator_report', description: 'report', schema: z.object({ text: z.string(), n: z.number().optional() }),
    execute: async () => 'ok' }
  it('exposes the raw shape, JSON schema and model-visible name', () => {
    expect(Object.keys(toRawShape(tool))).toEqual(['text', 'n'])
    expect(toJsonSchema(tool)).toMatchObject({ type: 'object', properties: { text: { type: 'string' } }, required: ['text'] })
    expect(listTools([tool])[0]).toMatchObject({ name: 'orchestrator_report', description: 'report' })
    expect(mcpToolName(tool.name)).toBe('mcp__sa__orchestrator_report')
  })
  it('validates arguments without throwing', () => {
    expect(parseArgs(tool, { text: 'x' })).toEqual({ ok: true, value: { text: 'x' } })
    const bad = parseArgs(tool, { text: 3 })
    expect(bad.ok).toBe(false)
  })
})
