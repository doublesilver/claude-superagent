/** In-panel Session navigation: the transcript route and the `claude --resume` command a person runs to take a Session over. */
import type { Route } from './client/route.ts'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Route of the transcript page of the Session `id` (the host's Session key). */
export const sessionRoute = (id: string): Route => ({ page: 'session', id })

/**
 * The Claude session uuid to resume: the `session_id` the transcript entries carry, else the key itself when it is a uuid.
 * Undefined when neither is one, because `claude --resume` accepts only a uuid or a title search.
 */
export function resumeUuid(key: string, entries: readonly unknown[]): string | undefined {
  for (const entry of entries) {
    const id = (entry as { session_id?: unknown; sessionId?: unknown } | null)?.session_id ?? (entry as { sessionId?: unknown } | null)?.sessionId
    if (typeof id === 'string' && UUID.test(id)) return id
  }
  return UUID.test(key) ? key : undefined
}

/** Shell command that resumes the Claude session `uuid` in a terminal. */
export const resumeCommand = (uuid: string): string => `claude --resume ${uuid}`
