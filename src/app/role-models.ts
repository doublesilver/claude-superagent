/** Resolves a role's model and effort from its saved setting, falling back to the machine configuration's default model. */
import type { Effort } from '../backend/types.ts'
import type { RoleModel } from '../policy.ts'

/** What a session of a role starts with. */
export interface RoleSelection { model: string; effort?: Effort }
/** The efforts `--effort` accepts. */
export const EFFORTS: readonly Effort[] = ['low', 'medium', 'high', 'xhigh', 'max']

/**
 * The model and effort a role runs with: its saved selection, or `fallback` (the configuration's `models.<role>`) when none is
 * saved. The saved `provider` is not used, because every model is Claude's. Any model name is accepted, as an alias or a full id.
 * @throws When the saved effort is not one `--effort` accepts.
 */
export function resolveRoleModel(model: RoleModel | null, fallback: string): RoleSelection {
  if (!model) return { model: fallback }
  const effort = model.reasoningEffort
  if (effort === undefined) return { model: model.model }
  if (!(EFFORTS as readonly string[]).includes(effort)) throw new Error(`Unknown effort ${effort}; use one of ${EFFORTS.join(', ')}`)
  return { model: model.model, effort: effort as Effort }
}
