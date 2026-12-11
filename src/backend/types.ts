/** The contract between the host and a Claude backend (CLI child process, Agent SDK, or a scripted fake). */
import type { z } from 'zod'

export type Role = 'orchestrator' | 'worker'
/** Logical key of a session: `orchestrator-<hash>` or `worker-<ticketId>`, as `workerSessionId` names them. */
export type SessionKey = string
export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'

/** How a failure is handled: `retrying` is already being retried by the backend, `budget-hold` pauses work without failing tickets. */
export type ErrorClass = 'retrying' | 'transient' | 'budget-hold' | 'permanent'
/** A classified backend failure (see `classify` in errors.ts). */
export interface BackendError {
  class: ErrorClass
  message: string
  code?: string
  status?: number | null
  /** For a `budget-hold`: when the usage limit resets (ISO), where the signal said so. */
  resetsAt?: string
}

/** Tools and limits a session runs under. */
export interface ToolProfile {
  /** `--tools` / `options.tools`. */
  builtinTools: string[]
  /** `--allowedTools` / `options.allowedTools`, including `mcp__sa__*`. */
  allowedTools: string[]
  /** Blocked commands, as `Bash(<name>)` and `Bash(<name> *)`. */
  disallowedTools: string[]
  permissionMode: 'dontAsk'
  /** A foreground command waits at most this long; a hook enforces it because the env cap cannot go below ten minutes. */
  bashForegroundCapMs: number
  /** False sets CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1. */
  backgroundTasks: boolean
  /** Refuse `sleep` and long timeouts so the router never holds back new input. */
  noWaitGuard: boolean
}
export interface SessionSpec {
  key: SessionKey
  role: Role
  cwd: string
  title: string
  model: string
  effort?: Effort
  systemPrompt: { mode: 'replace' | 'append'; text: string; revision: number }
  /**
   * Holds `.claude/skills/<name>/SKILL.md` of the prompt revision. The CLI loads it through `--plugin-dir` (a plugin whose `skills`
   * link here), because `--add-dir` skills do not load under `--setting-sources ""` (W0, package E); the SDK passes it as `additionalDirectories`.
   */
  skillsDir: string
  /** The complete child environment, built from an allowlist; nothing is inherited from `process.env`. */
  env: Record<string, string>
  profile: ToolProfile
}
/** `steer` joins the running turn, `queue` waits for a new turn, `inject` is recorded without waking the model. */
export type Delivery = 'steer' | 'queue' | { inject: string }
export interface OutboundMessage {
  /** `messageUuid(key, requestId)`: the same request always carries the same uuid. */
  uuid: string
  text: string
  images?: { data: string; mediaType: string }[]
  delivery: Delivery
}
export interface TaskInfo {
  id: string
  kind?: string
  description?: string
  startedAt: string
}
export interface TurnResult {
  subtype: string
  isError: boolean
  text?: string
  errors?: string[]
  /** The classified failure of a turn that ended in error (see `toBackendError`); `errors` keeps the raw messages. */
  error?: BackendError
  /** The assistant message's `error` code (`rate_limit`, `overloaded`, …), which tells repeated rate limits apart for the budget hold. */
  assistantError?: string
  /** The HTTP status of the model API call that failed the turn (`api_error_status`). */
  status?: number
  /** True when the host asked for this turn to end (`interrupt` or `close`) before its result came; absent otherwise. */
  interrupted?: boolean
  costUsd: number
  modelUsage: unknown
  numTurns: number
  /** Uuids of the messages this turn took into history. */
  consumed: string[]
  permissionDenials: number
}
export interface TranscriptEntry {
  uuid?: string
  role: 'user' | 'assistant' | 'system'
  text: string
  /** When the entry was written, where the transcript records it. */
  at?: string
}
export type BackendEvent =
  | { type: 'started'; key: SessionKey; sessionId: string; pid?: number
      init: { model: string; tools: string[]; mcpServers: { name: string; status: string }[]; apiKeySource: string; version: string } }
  | { type: 'turn-started'; key: SessionKey }
  | { type: 'consumed'; key: SessionKey; uuids: string[] }
  | { type: 'assistant-text'; key: SessionKey; text: string }
  | { type: 'task'; key: SessionKey; taskId: string; status: 'started' | 'completed' | 'failed' | 'stopped'; info?: TaskInfo }
  | { type: 'api-retry'; key: SessionKey; attempt: number; maxRetries: number; error: string; status: number | null; delayMs: number }
  | { type: 'turn-ended'; key: SessionKey; result: TurnResult }
  | { type: 'exited'; key: SessionKey; code: number | null; signal: string | null; error?: BackendError }

export interface SessionHandle {
  readonly key: SessionKey
  readonly sessionId: string
  status(): 'starting' | 'running' | 'idle' | 'closed'
  runningTasks(): readonly TaskInfo[]
  /** Resolves once the message is written to stdin or the stream; consumption is reported by the `consumed` event. */
  send(message: OutboundMessage): Promise<void>
  /** Ends the current turn and keeps the session. */
  interrupt(): Promise<void>
  /** False when the backend cannot stop a single task. */
  stopTask(taskId: string): Promise<boolean>
  /** Closes the session, background tasks included. */
  close(options: { graceMs: number }): Promise<void>
  whenIdle(signal?: AbortSignal): Promise<void>
  /** Text of the last assistant message, used for the worker-idle summary. */
  lastAssistantText(): string
}
export interface HostTool {
  name: string
  description: string
  schema: z.ZodObject<z.ZodRawShape>
  execute(args: unknown, signal: AbortSignal, caller: SessionKey): Promise<unknown>
}
export interface ClaudeBackend {
  readonly kind: 'cli' | 'sdk' | 'fake'
  /** Resumes the session when one exists for `spec.key`. */
  open(spec: SessionSpec, tools: HostTool[], signal: AbortSignal): Promise<SessionHandle>
  get(key: SessionKey): SessionHandle | undefined
  exists(sessionId: string): Promise<boolean>
  transcript(sessionId: string, offset: number, limit: number): Promise<TranscriptEntry[]>
  models(): Promise<{ id: string; label: string }[]>
  on(listener: (event: BackendEvent) => void): () => void
  /**
   * The session's Ticket ended for good and its process is gone: removes its package manager cache and temporary directories, which
   * an idle close keeps for the next open. Does nothing while the session is open or opening; an `open` waits for a discard in progress
   * and creates the directories again.
   */
  discard(key: SessionKey): Promise<void>
  dispose(graceMs: number): Promise<void>
}
