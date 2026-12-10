/** Idempotent message delivery to Claude sessions across process and host restarts. */
import { messageUuid } from '../backend/ids.ts'
import type { BackendEvent, ClaudeBackend, SessionHandle } from '../backend/types.ts'
import { KV } from '../kv.ts'
import type { Store } from './store.ts'

/** How many consumed uuids a session remembers; the oldest are forgotten first. */
export const DELIVERED_LIMIT = 1024
/** The uuid of the message delivered under `requestId` to session `sessionKey`, the same on every retry. */
export const promptedUuid = (sessionKey: string, requestId: string): string => messageUuid(sessionKey, requestId)

/**
 * Delivers messages to Claude sessions at most once per request id, across live and restarted sessions.
 * A message is held while it waits in a session's input (sent, not yet consumed) and once the backend reported its uuid as
 * consumed; consumed uuids are kept in `Store` (`KV.sessions.delivered`), so a re-created host does not send them again. A
 * message still waiting when its process exits is not held, because the process never took it into history.
 */
export class SessionDelivery {
  private readonly pending = new Map<string, Set<string>>()
  private readonly consumed = new Map<string, Set<string>>()
  /** The uuids this instance handed to each session, kept past their consumption, so a message someone else wrote is told apart. */
  private readonly sent = new Map<string, Set<string>>()
  private readonly unsubscribe: () => void
  constructor(backend: Pick<ClaudeBackend, 'on'>, private readonly store: Pick<Store, 'get' | 'set'>) {
    this.unsubscribe = backend.on(event => { this.observe(event) })
  }
  /** Stops listening to the backend. */
  dispose(): void { this.unsubscribe() }
  private observe(event: BackendEvent): void {
    if (event.type === 'consumed') {
      const waiting = this.pending.get(event.key)
      for (const uuid of event.uuids) waiting?.delete(uuid)
      this.remember(event.key, event.uuids)
    } else if (event.type === 'exited') this.pending.delete(event.key)
  }
  private delivered(sessionKey: string): Set<string> {
    let set = this.consumed.get(sessionKey)
    if (!set) { set = new Set(this.store.get(KV.sessions.delivered(sessionKey)) ?? []); this.consumed.set(sessionKey, set) }
    return set
  }
  private remember(sessionKey: string, uuids: readonly string[]): void {
    const set = this.delivered(sessionKey)
    for (const uuid of uuids) { set.delete(uuid); set.add(uuid) }
    while (set.size > DELIVERED_LIMIT) set.delete(set.values().next().value!)
    this.store.set(KV.sessions.delivered(sessionKey), [...set])
  }
  /** Whether session `sessionKey` holds the message delivered under `requestId`: waiting in its input, or taken into its history. */
  holds(sessionKey: string, requestId: string): boolean {
    const uuid = promptedUuid(sessionKey, requestId)
    return this.pending.get(sessionKey)?.has(uuid) === true || this.delivered(sessionKey).has(uuid)
  }
  /**
   * Whether this instance handed the message `uuid` to session `sessionKey`; false for one someone else wrote into the session,
   * such as a person. Only the latest `DELIVERED_LIMIT` messages per session are known.
   */
  sentByUs(sessionKey: string, uuid: string): boolean { return this.sent.get(sessionKey)?.has(uuid) === true }
  /**
   * Delivers once to the session's input as `queue` (next turn), `steer` (the running turn) or `inject` (recorded without waking
   * the model; the summary labels it), unless the session already holds it; `target.open` is called only then, so a request that
   * was delivered before does not start a process. `authorize` runs first, and again right before the message is sent, since the
   * session may take a while to (re)start; `accepted` runs once the message is held, whether sent now or before.
   */
  async send(target: { key: string; open(): Promise<SessionHandle> }, requestId: string, text: string,
    mode: 'queue' | 'steer' | { inject: string }, signal: AbortSignal, authorize?: () => void, accepted?: () => void): Promise<void> {
    signal.throwIfAborted()
    authorize?.()
    const sessionKey = target.key
    if (!this.holds(sessionKey, requestId)) {
      const uuid = promptedUuid(sessionKey, requestId)
      // Marked before anything is awaited, so a concurrent send of the same request does not deliver it twice.
      let waiting = this.pending.get(sessionKey)
      if (!waiting) { waiting = new Set(); this.pending.set(sessionKey, waiting) }
      waiting.add(uuid)
      try {
        const handle = await target.open()
        signal.throwIfAborted()
        authorize?.()
        // Recorded before the write, because a backend may report the message consumed while it is written.
        let sent = this.sent.get(sessionKey)
        if (!sent) { sent = new Set(); this.sent.set(sessionKey, sent) }
        sent.add(uuid)
        while (sent.size > DELIVERED_LIMIT) sent.delete(sent.values().next().value!)
        await handle.send({ uuid, text, delivery: typeof mode === 'object' ? { inject: mode.inject } : mode })
      } catch (error) {
        waiting.delete(uuid)
        throw error
      }
      // An injected message never wakes the model, so the write is all there is to wait for.
      if (typeof mode === 'object') { waiting.delete(uuid); this.remember(sessionKey, [uuid]) }
    }
    accepted?.()
  }
}
