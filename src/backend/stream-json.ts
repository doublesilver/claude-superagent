/**
 * Turns the `--output-format stream-json` frames of `claude -p` into `BackendEvent`s (frame shapes: docs/evidence/w0-claude-flags.md).
 * Turn boundaries follow W0: `system/init` is sent again every turn, and a `shouldQuery:false` input yields an `init` and an empty
 * `result` (num_turns 0) that belong to no turn.
 */
import { toBackendError } from './errors.ts'
import type { BackendEvent, SessionKey, TaskInfo, TurnResult } from './types.ts'

/** One decoded stdout line. */
export type Frame = Record<string, unknown>
/** What the translator reports besides plain backend events. */
export type Signal =
  | BackendEvent
  | { type: 'control-response'; requestId: string; ok: boolean; response: unknown; error?: string }
  /** A `system/init` frame, for the host to verify `apiKeySource` and the MCP connection. */
  | { type: 'init'; apiKeySource: string; mcpServers: { name: string; status: string }[]; model: string }
  /** The command with this client uuid left the CLI's queue (completed, or cancelled by an interrupt). */
  | { type: 'settled'; uuid: string }
  /** `rate_limit_event` with `status: "rejected"`; `resetsAt` is an ISO instant when the frame carried one. */
  | { type: 'usage-rejected'; resetsAt?: string }

/** Decodes one stdout line; anything that is not a JSON object (a stray log line) is dropped. */
export function parseFrame(line: string): Frame | undefined {
  if (!line.trim()) return undefined
  try {
    const value: unknown = JSON.parse(line)
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Frame : undefined
  } catch { return undefined }
}
const str = (value: unknown): string | undefined => typeof value === 'string' ? value : undefined
const num = (value: unknown): number | undefined => typeof value === 'number' && Number.isFinite(value) ? value : undefined
const strings = (value: unknown): string[] => Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
const TASK_ENDS = new Set(['completed', 'failed', 'stopped'])

/** Stateful translator of one `claude` process's frames; create a new one per process (cost totals restart with the process). */
export class StreamTranslator {
  private inTurn = false
  /** Between an inject's `started` and its empty `result`: an `init` here does not open a turn. */
  private inInject = false
  private consumed: string[] = []
  private assistantError: string | undefined
  /** Cumulative `total_cost_usd` seen so far; null until the first result when the session was resumed with an unknown total. */
  private lastTotalCost: number | null
  private readonly tasks = new Map<string, TaskInfo>()
  /**
   * `costBaseline` is the session's cumulative cost before this process: 0 for a new session, the last known total for a resumed one, and
   * null when unknown (then the first turn reports no cost rather than the whole history).
   */
  constructor(private readonly key: SessionKey, private readonly injected: ReadonlySet<string>, private readonly now: () => Date = () => new Date(), costBaseline: number | null = 0) {
    this.lastTotalCost = costBaseline
  }
  /** The cumulative cost reported by the last result. */
  get totalCost(): number | null { return this.lastTotalCost }
  /** True while a turn is open (between `turn-started` and `turn-ended`). */
  get turnOpen(): boolean { return this.inTurn }
  /** Set by the session when the host asks the running turn to end; the next result carries it and clears it. */
  interruptRequested = false
  /** Translates one frame; unknown frames yield nothing. */
  translate(frame: Frame): Signal[] {
    switch (frame.type) {
      case 'control_response': return this.controlResponse(record(frame.response))
      case 'command_lifecycle': return this.lifecycle(str(frame.command_uuid), str(frame.state))
      case 'system': return this.system(frame)
      case 'assistant': return this.assistant(frame)
      case 'rate_limit_event': return this.rateLimit(record(frame.rate_limit_info))
      case 'result': return this.result(frame)
      default: return []
    }
  }
  private startTurn(out: Signal[]): void {
    if (this.inTurn) return
    this.inTurn = true
    out.push({ type: 'turn-started', key: this.key })
  }
  private controlResponse(response: Record<string, unknown>): Signal[] {
    const requestId = str(response.request_id)
    if (!requestId) return []
    const ok = response.subtype === 'success'
    return [{ type: 'control-response', requestId, ok, response: response.response, ...ok ? {} : { error: str(response.error) ?? 'control request failed' } }]
  }
  private lifecycle(uuid: string | undefined, state: string | undefined): Signal[] {
    if (!uuid) return []
    const out: Signal[] = []
    if (state === 'started') {
      if (this.injected.has(uuid)) this.inInject = true
      else {
        this.startTurn(out)
        this.consumed.push(uuid)
      }
      out.push({ type: 'consumed', key: this.key, uuids: [uuid] })
    } else if (state === 'completed' || state === 'cancelled') out.push({ type: 'settled', uuid })
    return out
  }
  private system(frame: Frame): Signal[] {
    const out: Signal[] = []
    switch (frame.subtype) {
      case 'init': {
        const mcpServers = Array.isArray(frame.mcp_servers) ? frame.mcp_servers.map(record).map(item => ({ name: str(item.name) ?? '', status: str(item.status) ?? '' })) : []
        out.push({ type: 'init', apiKeySource: str(frame.apiKeySource) ?? 'unknown', mcpServers, model: str(frame.model) ?? '' })
        // A wake-up by a background task has no command; the init is the first sign of its turn.
        if (!this.inInject) this.startTurn(out)
        for (const uuid of strings(frame.user_message_uuids)) {
          if (this.injected.has(uuid) || this.consumed.includes(uuid)) continue
          this.consumed.push(uuid)
          out.push({ type: 'consumed', key: this.key, uuids: [uuid] })
        }
        break
      }
      case 'api_retry':
        out.push({ type: 'api-retry', key: this.key, attempt: num(frame.attempt) ?? 1, maxRetries: num(frame.max_retries) ?? 0, error: str(frame.error) ?? 'unknown',
          status: num(frame.error_status) ?? null, delayMs: num(frame.retry_delay_ms) ?? 0 })
        break
      case 'task_started': {
        const id = str(frame.task_id)
        if (!id) break
        const kind = str(frame.task_type), description = str(frame.description)
        const info: TaskInfo = { id, startedAt: str(frame.written_at) ?? this.now().toISOString(), ...kind ? { kind } : {}, ...description ? { description } : {} }
        this.tasks.set(id, info)
        out.push({ type: 'task', key: this.key, taskId: id, status: 'started', info })
        break
      }
      case 'task_notification': {
        const id = str(frame.task_id), status = str(frame.status)
        if (!id || !status || !TASK_ENDS.has(status)) break
        const info = this.tasks.get(id)
        this.tasks.delete(id)
        out.push({ type: 'task', key: this.key, taskId: id, status: status as 'completed' | 'failed' | 'stopped', ...info ? { info } : {} })
        break
      }
    }
    return out
  }
  private assistant(frame: Frame): Signal[] {
    if (frame.parent_tool_use_id) return []
    const error = str(frame.error)
    if (error) this.assistantError = error
    const content = record(frame.message).content
    const text = Array.isArray(content)
      ? content.map(record).filter(block => block.type === 'text').map(block => str(block.text) ?? '').join('')
      : str(content) ?? ''
    return text ? [{ type: 'assistant-text', key: this.key, text }] : []
  }
  private rateLimit(info: Record<string, unknown>): Signal[] {
    if (info.status !== 'rejected') return []
    const resetsAt = num(info.resetsAt)
    return [{ type: 'usage-rejected', ...resetsAt !== undefined ? { resetsAt: new Date(resetsAt * 1000).toISOString() } : {} }]
  }
  private result(frame: Frame): Signal[] {
    const isError = frame.is_error === true
    // shouldQuery:false makes the CLI answer with an empty result of zero turns; it is not a turn boundary (W0 #1).
    if (frame.num_turns === 0 && !isError) {
      this.inInject = false
      return []
    }
    const out: Signal[] = []
    this.startTurn(out)
    for (const uuid of strings(frame.user_message_uuids)) if (!this.injected.has(uuid) && !this.consumed.includes(uuid)) this.consumed.push(uuid)
    const total = num(frame.total_cost_usd) ?? this.lastTotalCost ?? 0
    const errors = [...this.assistantError ? [this.assistantError] : [], ...strings(frame.errors)]
    const text = str(frame.result)
    const subtype = str(frame.subtype) ?? 'unknown'
    const status = num(frame.api_error_status)
    const interrupted = this.interruptRequested
    this.interruptRequested = false
    const error = isError || subtype.startsWith('error_') ? toBackendError({ kind: 'result', subtype, isError, message: errors.join('\n'), hostInterrupted: interrupted,
      ...this.assistantError ? { assistantError: this.assistantError } : {}, ...status !== undefined ? { status } : {} }, errors.join('\n') || subtype) : undefined
    const result: TurnResult = { subtype, isError, ...text ? { text } : {}, ...errors.length ? { errors } : {}, ...error ? { error } : {}, ...interrupted ? { interrupted } : {},
      ...this.assistantError ? { assistantError: this.assistantError } : {}, ...status !== undefined ? { status } : {},
      costUsd: Math.max(0, total - (this.lastTotalCost ?? total)), modelUsage: frame.modelUsage ?? {}, numTurns: num(frame.num_turns) ?? 0, consumed: this.consumed,
      permissionDenials: Array.isArray(frame.permission_denials) ? frame.permission_denials.length : 0 }
    this.lastTotalCost = total
    this.consumed = []
    this.assistantError = undefined
    this.inTurn = false
    this.inInject = false
    out.push({ type: 'turn-ended', key: this.key, result })
    return out
  }
}
