/**
 * The two session profiles that `cordis.patch.yml` configured for DSH (the worker and router presets), as typed data.
 * Values marked `W0:` depend on the CLI spike (docs/evidence/w0-claude-flags.md) and must be re-checked against it.
 */
import { mcpToolName } from './host-tools.ts'
import type { Role, ToolProfile } from './types.ts'

/** Foreground command cap of both presets (`timeoutMs`/`maxTimeoutMs: 5000`): a long command must not hold back a person's message. */
export const BASH_FOREGROUND_CAP_MS = 5000
/** All host tools of the `sa` MCP server, as an allow rule. */
export const HOST_TOOLS_RULE = mcpToolName('*')

const WORKER_BUILTIN = ['Bash', 'Read', 'Write', 'Edit', 'Glob', 'Grep', 'WebSearch', 'Skill', 'TodoWrite', 'Agent']
/** The router reads and routes but never edits (`tool-fs` with `write: false, edit: false`). */
const ROUTER_BUILTIN = ['Bash', 'Read', 'Skill']

/** Profile of a ticket's worker session. */
export const WORKER_PROFILE: ToolProfile = {
  builtinTools: WORKER_BUILTIN,
  allowedTools: [...WORKER_BUILTIN, HOST_TOOLS_RULE],
  disallowedTools: [],
  permissionMode: 'dontAsk',
  bashForegroundCapMs: BASH_FOREGROUND_CAP_MS,
  backgroundTasks: true,
  noWaitGuard: false,
}
/** Profile of the main (orchestrator) session. */
export const ROUTER_PROFILE: ToolProfile = {
  builtinTools: ROUTER_BUILTIN,
  allowedTools: [...ROUTER_BUILTIN, HOST_TOOLS_RULE],
  disallowedTools: [],
  permissionMode: 'dontAsk',
  bashForegroundCapMs: BASH_FOREGROUND_CAP_MS,
  backgroundTasks: false,
  noWaitGuard: true,
}
/** Backend options that follow from the role rather than from the tool lists. */
export interface RoleOptions {
  /** The router replaces the system prompt; a worker appends to Claude Code's. */
  systemPromptMode: 'replace' | 'append'
  /** W0 #5: whether a changed prompt is honoured on `--resume` with `--system-prompt-snapshot off`. */
  systemPromptSnapshot: false
  /** W0: `--permission-prompts none`; the flag is documented but untested. */
  permissionPrompts: 'none'
  /** W0 #4: which settings sources the CLI loads; `[]` keeps user and project CLAUDE.md out. */
  settingSources: string[]
}
const ROLE_OPTIONS: Record<Role, RoleOptions> = {
  worker: { systemPromptMode: 'append', systemPromptSnapshot: false, permissionPrompts: 'none', settingSources: [] },
  orchestrator: { systemPromptMode: 'replace', systemPromptSnapshot: false, permissionPrompts: 'none', settingSources: [] },
}
/** The profile of a role. */
export const profileFor = (role: Role): ToolProfile => role === 'orchestrator' ? ROUTER_PROFILE : WORKER_PROFILE
/** Role-dependent backend options. */
export const roleOptions = (role: Role): RoleOptions => ROLE_OPTIONS[role]
/** Deny rules that block commands by name; they do not stop an absolute path, which is why the shims stay. */
export const blockedCommandRules = (names: readonly string[]): string[] => [...new Set(names)].flatMap(name => [`Bash(${name})`, `Bash(${name} *)`])
/** `profile` with the installation's blocked commands added to its deny rules. */
export const withBlockedCommands = (profile: ToolProfile, names: readonly string[]): ToolProfile =>
  ({ ...profile, disallowedTools: [...profile.disallowedTools, ...blockedCommandRules(names)] })
/** Env variables the profile adds to the child environment. */
export function profileEnv(profile: ToolProfile): Record<string, string> {
  return {
    // W0 #2: whether lowering the default is honoured is unverified; the PreToolUse hook is the enforcement either way.
    BASH_DEFAULT_TIMEOUT_MS: String(profile.bashForegroundCapMs),
    ...profile.backgroundTasks ? {} : { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1' },
  }
}
