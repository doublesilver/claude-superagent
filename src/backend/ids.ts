/** Deterministic identifiers: the same session key or request always maps to the same uuid, so a resend is recognisable. */
import { createHash } from 'node:crypto'
import type { SessionKey } from './types.ts'

/** Fixed namespace for every uuid this product derives. */
export const NAMESPACE = '6f0b4f7e-3c1d-5a2e-9b84-1d2c7e5a9f10'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** True for a lowercase canonical uuid string. */
export const isUuid = (text: string): boolean => UUID.test(text)

/** RFC 4122 version 5 (SHA-1) uuid of `name` within `namespace`. */
export function uuidV5(name: string, namespace: string = NAMESPACE): string {
  if (!isUuid(namespace)) throw new Error(`namespace is not a uuid: ${namespace}`)
  const hash = createHash('sha1').update(Buffer.from(namespace.replaceAll('-', ''), 'hex')).update(name, 'utf8').digest()
  hash[6] = (hash[6]! & 0x0f) | 0x50
  hash[8] = (hash[8]! & 0x3f) | 0x80
  const hex = hash.subarray(0, 16).toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}
/** The Claude session uuid of a logical session key (`--session-id` on first start, `--resume` after). */
export const sessionUuid = (key: SessionKey): string => uuidV5(`session:${key}`)
/** The client uuid of a message to a session; a resend of the same request carries the same uuid. JSON-encoded so no key/request pair can collide by where the join falls. */
export const messageUuid = (key: SessionKey, requestId: string): string => uuidV5(`message:${JSON.stringify([key, requestId])}`)
