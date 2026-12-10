/**
 * The two session profiles that `cordis.patch.yml` configured for the earlier host (the worker and router presets), as typed data,
 * and the CLI isolation flags measured in the W0 spike (docs/evidence/w0-claude-flags.md; `W0 #n` below refers to its items).
 */
import { mcpToolName } from './host-tools.ts'
import type { Role, ToolProfile } from './types.ts'

/** Foreground command cap of both presets (`timeoutMs`/`maxTimeoutMs: 5000`): a long command must not hold back a person's message. */
export const BASH_FOREGROUND_CAP_MS = 5000
/** The router refuses a Bash `timeout` above this and any `sleep`, so it never holds back new input (`sessions.ts` noWait guard). */
export const NO_WAIT_MAX_TIMEOUT_MS = 30_000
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
  /** W0 #5 (PASS): `--system-prompt-snapshot off` makes `--resume` honour a changed prompt; the default keeps the old one. */
  systemPromptSnapshot: false
  /** W0 #4e (PASS): `--permission-prompts none` with `dontAsk`; host tool calls succeed with no permission denials. */
  permissionPrompts: 'none'
  /** W0 #4: `--setting-sources ""` keeps user hooks, plugins and the global CLAUDE.md out (`local` gives the same result). */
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
    // W0 #2 (PASS): the env default moves a command to the background after the cap; the PreToolUse hook also clamps an explicit `timeout`.
    BASH_DEFAULT_TIMEOUT_MS: String(profile.bashForegroundCapMs),
    ...profile.backgroundTasks ? {} : { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1' },
  }
}

/** Flags every session starts with (W0 #1-#7). */
export const CLI_COMMON_ARGS: readonly string[] = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose']
/** Isolation and permission flags (W0 #4, #4e): `--strict-mcp-config` alone isolates nothing; `--setting-sources ""` removes user hooks and CLAUDE.md. Built-in plugins and skills stay, which is normal. */
export const CLI_ISOLATION_ARGS: readonly string[] = ['--strict-mcp-config', '--setting-sources', '', '--permission-mode', 'dontAsk', '--permission-prompts', 'none']
/** Permission rule that denies the Read tool (and Grep and Glob, W0 #7) for `path` and everything under it; `//` marks an absolute path. */
export const readDenyRules = (path: string): string[] => [`Read(/${path})`, `Read(/${path.replace(/\/+$/, '')}/**)`]
/**
 * The `--settings` file content: the PreToolUse hook, plus sandbox `denyRead` and permission `Read` deny rules for `denyPaths`.
 * W0 #7: either one alone leaks (Read deny misses `python3 open()`, sandbox misses the Read tool), and `allowUnsandboxedCommands: false` is required.
 */
export function isolationSettings(options: { hookCommand: string; denyPaths: readonly string[] }): Record<string, unknown> {
  const denyPaths = [...new Set(options.denyPaths)]
  return {
    hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: options.hookCommand }] }] },
    sandbox: { enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false, filesystem: { denyRead: denyPaths } },
    permissions: { deny: denyPaths.flatMap(readDenyRules) },
  }
}
