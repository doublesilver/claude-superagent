/** The machine limits of the configuration file as the panel's Deployment page edits them (`GET`/`PUT deployment`). */
import { createHash } from 'node:crypto'
import { readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { z } from 'zod'
import { parseConfig } from '../config.ts'

const KEYS = ['promptMaxChars', 'admissionContextMaxPages', 'admissionContextTimeoutMs'] as const
/** Body of `PUT deployment`: `null` removes a limit so its default applies again; `revision` is the one `GET deployment` returned. */
export const DeploymentSave = z.strictObject({
  revision: z.number().int().nonnegative(),
  limits: z.strictObject(Object.fromEntries(KEYS.map(key => [key, z.number().nullable().optional()])) as Record<typeof KEYS[number], z.ZodOptional<z.ZodNullable<z.ZodNumber>>>),
})
/** A save the configuration would reject, which the request is at fault for (400), unlike a file the host cannot write. */
export class InvalidDeployment extends Error {}
/** What the panel reads: whether the host may write, the file's revision, and the limits the file sets (not the defaults). */
export interface DeploymentView { revision: number; writable: boolean; limits: Record<string, number> }

/** Raw file text ('' when it does not exist) and its parsed object. */
function readRaw(file: string): { text: string; value: Record<string, unknown> } {
  let text = ''
  try { text = readFileSync(file, 'utf8') } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  if (!text.trim()) return { text, value: {} }
  const value: unknown = JSON.parse(text)
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('The configuration file is not a JSON object')
  return { text, value: value as Record<string, unknown> }
}
/** A number that changes whenever the file's bytes do, so a save made on a stale view is detected. */
const revisionOf = (text: string): number => Number.parseInt(createHash('sha256').update(text).digest('hex').slice(0, 12), 16)

/** The limits set in `file`, or an empty read-only view when the server was started without a writable file. */
export function readDeployment(file: string | undefined): DeploymentView {
  if (!file) return { revision: 0, writable: false, limits: {} }
  const { text, value } = readRaw(file)
  const limits = typeof value.limits === 'object' && value.limits !== null ? value.limits as Record<string, unknown> : {}
  return { revision: revisionOf(text), writable: true,
    limits: Object.fromEntries(KEYS.flatMap(key => typeof limits[key] === 'number' ? [[key, limits[key]]] : [])) }
}
/**
 * Applies `save` to `file`: false when the file changed since `save.revision` or the host has no file; throws when the result
 * would not be a valid configuration. The new text goes to a sibling file (mode 0600) that replaces the old one in one rename.
 */
export function saveDeployment(file: string | undefined, save: z.infer<typeof DeploymentSave>): boolean {
  if (!file) return false
  const { text, value } = readRaw(file)
  if (revisionOf(text) !== save.revision) return false
  const limits = { ...typeof value.limits === 'object' && value.limits !== null ? value.limits as Record<string, unknown> : {} }
  for (const [key, change] of Object.entries(save.limits)) {
    if (change === null) delete limits[key]
    else if (change !== undefined) limits[key] = change
  }
  const next = { ...value, limits }
  try { parseConfig(next) } catch (error) { throw new InvalidDeployment(error instanceof Error ? error.message : String(error)) }
  const target = realTarget(file)
  const temporary = join(dirname(target), `.${process.pid}.${Date.now()}.config.tmp`)
  writeFileSync(temporary, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 })
  renameSync(temporary, target)
  return true
}
/**
 * The file a save replaces: where `file` resolves to, so a symlinked configuration keeps its link and the rename stays in the target's
 * directory; a new file goes into the resolved directory, which must exist.
 */
function realTarget(file: string): string {
  try { return realpathSync(file) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  try { return join(realpathSync(dirname(file)), basename(file)) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(`The configuration file cannot be saved: its directory ${dirname(file)} does not exist`)
    throw error
  }
}
