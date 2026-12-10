/**
 * The two session profiles that `cordis.patch.yml` configured for the earlier host (the worker and router presets), as typed data,
 * and the CLI isolation flags measured in the W0 spike (docs/evidence/w0-claude-flags.md; `W0 #n` below refers to its items).
 */
import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, readdirSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { mcpToolName } from './host-tools.ts'
import type { Role, ToolProfile } from './types.ts'

/** Foreground command cap of both presets (`timeoutMs`/`maxTimeoutMs: 5000`): a long command must not hold back a person's message. */
export const BASH_FOREGROUND_CAP_MS = 5000
/** The router refuses a Bash `timeout` above this and any `sleep`, so it never holds back new input (`sessions.ts` noWait guard). */
export const NO_WAIT_MAX_TIMEOUT_MS = 30_000
/** All host tools of the `sa` MCP server, as an allow rule. */
export const HOST_TOOLS_RULE = mcpToolName('*')

const WORKER_BUILTIN = ['Bash', 'Read', 'Write', 'Edit', 'Glob', 'Grep', 'WebSearch', 'Skill', 'TodoWrite', 'Agent']
/**
 * `Write(*)`/`Edit(*)` pre-approve the tool only in the working directories, where the bare name would approve any path
 * (permissions "Allow a file tool outside the working directories"); `isolationSettings` also turns on the write block those docs ask for.
 */
const WORKER_ALLOWED = WORKER_BUILTIN.map(name => name === 'Write' || name === 'Edit' ? `${name}(*)` : name)
/** The router reads and routes but never edits (`tool-fs` with `write: false, edit: false`). */
const ROUTER_BUILTIN = ['Bash', 'Read', 'Skill']

/** Profile of a ticket's worker session. */
export const WORKER_PROFILE: ToolProfile = {
  builtinTools: WORKER_BUILTIN,
  allowedTools: [...WORKER_ALLOWED, HOST_TOOLS_RULE],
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
/** The same for every built-in tool that edits files (`Write` rules with a path do not match; permissions "What Read and Edit rules cover"). */
export const editDenyRules = (path: string): string[] => [`Edit(/${path})`, `Edit(/${path.replace(/\/+$/, '')}/**)`]

/**
 * Hosts sandboxed commands may reach: git and gh on GitHub, the npm, Yarn and PyPI registries, and the Feishu/Lark open API that
 * lark-cli calls. Anything else is denied, because under `dontAsk` the sandbox denies a host outside the allowlist instead of asking.
 */
export const DEFAULT_ALLOWED_DOMAINS: readonly string[] = ['github.com', 'api.github.com', 'codeload.github.com', '*.githubusercontent.com',
  'objects.githubusercontent.com', 'registry.npmjs.org', 'registry.yarnpkg.com', 'pypi.org', 'files.pythonhosted.org', 'open.feishu.cn', 'accounts.feishu.cn',
  'open.larksuite.com', 'accounts.larksuite.com']
/**
 * Credentials under the home directory no session may read. The agent's own gh and lark-cli use separate directories
 * (`GH_CONFIG_DIR`, `LARKSUITE_CLI_CONFIG_DIR`, docs/006), so the operator's defaults `~/.config/gh` and `~/.lark-cli` are denied.
 */
const HOME_SECRETS = ['.config/gh', '.lark-cli', '.ssh', '.aws', '.config/claude', '.gnupg', '.netrc', '.git-credentials']
/** The default deny paths under `home` that a worker must never read: the operator's own credentials. */
export const homeSecretPaths = (home: string = homedir()): string[] => HOME_SECRETS.map(name => join(home, name))
/** Whether `path` equals, contains or lies inside any of `denied`: opening it for reads would reopen a denied path. */
export const overlapsDenied = (path: string, denied: readonly string[]): boolean => denied.some(deny => within(path, deny) || within(deny, path))
/**
 * The agent's own gh and lark-cli credentials (docs/006): a worker's sandboxed `gh`, `git push` and `lark-cli` read them, so only the
 * Read tool is denied them there; the orchestrator leaves CLI reads to workers (prompts/cli.md), so its sandbox is denied them too.
 */
const AGENT_SECRETS = ['.config/gh-agent', '.lark-cli-superagent']
/** The default of `isolation.agentSecretPaths`: the agent's credential directories under `home`. */
export const defaultAgentSecretPaths = (home: string = homedir()): string[] => AGENT_SECRETS.map(name => join(home, name))
/**
 * The file name of a session key: the key itself when it is plainly safe, else its sanitised form and a hash of the key, so two keys that
 * sanitise alike (or differ only in case, on a case-insensitive disk) never share run files or a cache directory.
 */
export const safeName = (key: string): string => /^[a-z0-9][a-z0-9._-]*$/.test(key) ? key
  : `${key.replace(/[^A-Za-z0-9._-]/g, '_')}+${createHash('sha256').update(key).digest('hex').slice(0, 8)}`
/** Where each session's package manager caches go, which its sandboxed commands may write; the default `~/.npm` and the like are not writable. */
export const sessionCacheDir = (key: string): string => join(tmpdir(), 'claude-superagent-cache', safeName(key))
/**
 * The session's own root for `CLAUDE_CODE_TMPDIR`: Claude Code's sandbox then gives the session's commands `<root>/claude-<uid>` as
 * `$TMPDIR` and no longer opens the `/tmp/claude-<uid>` every other session on the machine shares. It is short on purpose: for a long
 * override the CLI falls back to the shared directory without saying so (2.1.341: a 25-character root kept its own `$TMPDIR`, a
 * 43-character one fell back; docs/evidence/w5-sandbox-writes.md). The hash covers the user and the state directory, so two
 * installations never meet in one.
 */
export const sessionTmpDir = (key: string, stateDir: string): string =>
  `/tmp/csa-${createHash('sha256').update(JSON.stringify([process.getuid?.() ?? 0, stateDir, key])).digest('hex').slice(0, 12)}`
/**
 * Creates `dir` (mode 0700) and refuses one that is not the process's own private directory: `/tmp/csa-<hash>` is predictable, so
 * another local user may have created it, or planted a symlink there, first. `uid` is a parameter so the owner check can be tested.
 */
export const preparePrivateDir = (dir: string, uid: number | undefined = process.getuid?.()): void => {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const info = lstatSync(dir)
  if (!info.isDirectory()) throw new Error(`${dir} is a symlink or not a directory; remove it and start the session again`)
  if (uid !== undefined && info.uid !== uid) throw new Error(`${dir} is owned by uid ${info.uid}, not ${uid}; another user created it first`)
  if (info.mode & 0o077) throw new Error(`${dir} has mode ${(info.mode & 0o777).toString(8)}, which lets other users in; remove it and start the session again`)
}
/**
 * The variables that point npm, pnpm, pip, uv, Yarn and Go at `dir` (`sessionCacheDir`), measured in docs/evidence/w5-sandbox-writes.md.
 * pnpm 11 reads only `pnpm_config_*`. `XDG_CACHE_HOME` is not set: it would also move corepack's cache, so corepack would fetch pnpm
 * again in every session, which failed inside the sandbox. `CARGO_HOME` is left alone: it also holds cargo's configuration, registry
 * credentials and installed binaries, and crates.io is not an allowed host by default (docs/006).
 */
export const cacheEnv = (dir: string): Record<string, string> => ({
  npm_config_cache: join(dir, 'npm'), PIP_CACHE_DIR: join(dir, 'pip'), YARN_CACHE_FOLDER: join(dir, 'yarn'),
  pnpm_config_store_dir: join(dir, 'pnpm', 'store'), pnpm_config_cache_dir: join(dir, 'pnpm', 'cache'), UV_CACHE_DIR: join(dir, 'uv'),
  GOMODCACHE: join(dir, 'go', 'mod'), GOCACHE: join(dir, 'go', 'build'),
})
/** Files under the Claude Code configuration directory that would change how a later session starts, or run code outside the sandbox. */
const CLAUDE_CONFIG_PROTECTED = ['settings.json', 'settings.local.json', 'hooks', 'plugins', 'skills', 'agents', 'commands', 'CLAUDE.md']
/**
 * Entries of the state directory a session needs to read: the shims on its PATH, the git configuration `GIT_CONFIG_GLOBAL` names
 * (src/infra/environment.ts), and the skills and their plugin links (src/app/sessions.ts, src/backend/cli.ts). None holds a secret.
 */
const STATE_READABLE = ['worker-bin', 'worker-gitconfig', 'skills', 'plugins']
/** State directory entries the host creates (or may create later), denied even before they exist. */
const STATE_ENTRIES = ['orchestrator.sqlite', 'orchestrator.sqlite-wal', 'orchestrator.sqlite-shm', 'orchestrator.sqlite-journal', 'run', 'router-cwd', 'work', ...STATE_READABLE]

/** Whether `path` is `dir` or lies under it. */
const within = (path: string, dir: string): boolean => {
  const rest = relative(dir, path)
  return rest === '' || (!rest.startsWith('..') && !isAbsolute(rest))
}
/**
 * `root` as the paths to deny so that everything under it is covered except `keep`: `[root]` when `keep` is outside it, else each entry
 * (existing ones plus `extra` names at the top) with the directories on the way to `keep` opened up. A deny on a directory that holds
 * `keep` would win over the session's own access, so none is returned.
 */
function allBut(root: string, keep: string, extra: readonly string[] = []): string[] {
  if (!within(keep, root)) return [root]
  if (keep === root) return []
  let names: string[]
  try { names = readdirSync(root) } catch { names = [] }
  return [...new Set([...names, ...extra])].flatMap(name => {
    const path = join(root, name)
    return within(keep, path) ? allBut(path, keep) : [path]
  })
}

/** Where a session runs and what besides the built-in defaults it must not read, write or reach. */
export interface IsolationOptions {
  /** The PreToolUse Bash hook command; the SDK backend passes its hook as a callback instead. */
  hookCommand?: string
  /** The session's own working directory: the only place its file tools may write, and its only readable part of the state directory. */
  cwd: string
  stateDir: string
  /** Claude Code's configuration directory (`$CLAUDE_CONFIG_DIR` or `~/.claude`). */
  claudeConfigDir: string
  /** Default `os.homedir()`. */
  home?: string
  /** Further paths no session may read: the configuration file, `isolation.extraDenyPaths`, `<stateDir>/run`. */
  denyRead?: readonly string[]
  /** Further paths no session may write: the installation directory and the configuration file. */
  denyWrite?: readonly string[]
  /** Hosts sandboxed commands may reach; default `DEFAULT_ALLOWED_DOMAINS`. */
  allowedDomains?: readonly string[]
  /** Default `worker`; the orchestrator's sandbox is also denied the agent's CLI credentials. */
  role?: Role
  /** The session's package manager cache directory (`sessionCacheDir`), which its sandboxed commands may write. */
  cacheDir?: string
  /** Where `GH_CONFIG_DIR` and `LARKSUITE_CLI_CONFIG_DIR` are read from, when they name other credential directories; default `process.env`. */
  env?: Readonly<Record<string, string | undefined>>
  /** The agent's own CLI credential directories (`isolation.agentSecretPaths`); default `defaultAgentSecretPaths(home)`. */
  agentSecretPaths?: readonly string[]
  /** Whether Claude Code adds its commit trailer and pull request attribution; default false, as the agent's account authors the work. */
  attribution?: boolean
}
/**
 * The `--settings` content: the PreToolUse hook, the sandbox, and permission deny rules.
 * W0 #7: sandbox `denyRead` and permission `Read` deny each leak alone (Read deny misses `python3 open()`, the sandbox misses the Read tool),
 * and `allowUnsandboxedCommands: false` is required. Writes follow the same split: the sandbox covers only Bash, so the file tools get
 * `permissions.blockWritesOutsideWorkingDirectories` (settings-reference; "doesn't limit shell commands") plus `Edit` deny rules.
 */
export function isolationSettings(options: IsolationOptions): Record<string, unknown> {
  const home = options.home ?? homedir()
  const cwd = resolve(options.cwd), stateDir = resolve(options.stateDir)
  // The other tickets' worktrees sit beside this one under the execution root, which may lie outside the state directory; a root
  // that holds the home or a temporary directory is left alone, as denying it would cut off the tools and scratch space there.
  const parent = dirname(cwd)
  const shared = [home, tmpdir(), '/tmp', '/private/tmp']
  const areas = [stateDir, ...!within(parent, stateDir) && !shared.some(dir => within(dir, parent)) ? [parent] : []]
  const fenced = areas.flatMap(area => allBut(area, cwd, area === stateDir ? STATE_ENTRIES : []))
  const readable = new Set(STATE_READABLE.map(name => join(stateDir, name)))
  const secrets = [...HOME_SECRETS.map(name => join(home, name)), join(options.claudeConfigDir, '.credentials*'), join(stateDir, 'run')]
  const env = options.env ?? process.env
  // A credential path that overlaps a deny path would reopen the operator's own credentials to the worker (allowRead beats denyRead).
  const agentSecrets = [...new Set([...options.agentSecretPaths ?? defaultAgentSecretPaths(home),
    ...[env.GH_CONFIG_DIR, env.LARKSUITE_CLI_CONFIG_DIR].filter((path): path is string => !!path && isAbsolute(path))])].filter(path => {
    if (!overlapsDenied(path, [...secrets, ...options.denyRead ?? []])) return true
    console.warn(`claude-superagent leaves ${path} out of the agent's credential paths: it overlaps a path sessions may not read`)
    return false
  })
  const router = options.role === 'orchestrator'
  const denyRead = [...new Set([...secrets, ...router ? agentSecrets : [], ...options.denyRead ?? []])]
  const denyWrite = [...new Set([...fenced, ...options.denyWrite ?? [], join(home, 'Library', 'LaunchAgents'),
    ...CLAUDE_CONFIG_PROTECTED.map(name => join(options.claudeConfigDir, name)), join(home, '.claude.json')])]
  const readFence = fenced.filter(path => !readable.has(path))
  return {
    // settings-reference `attribution`: `false` drops the Co-Authored-By trailer, the PR text and the session link (2.1.281 or later).
    ...options.attribution ? {} : { attribution: false },
    ...options.hookCommand ? { hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: options.hookCommand }] }] } } : {},
    sandbox: {
      enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false,
      // A worker's `gh` (Go) verifies TLS through macOS trustd, which the sandbox closes by default: every call then fails with
      // `x509: OSStatus -26276` while git, which reads its own CA bundle, still pushes (measured on 2.1.341, docs/evidence/e2e-github.md).
      // The setting opens only that service; the orchestrator runs no CLI, so its sandbox stays without it.
      ...router ? {} : { enableWeakerNetworkIsolation: true },
      // sandboxing "denyRead/allowRead": where read rules overlap the narrower path applies, so the whole area is denied and the
      // session's own directory and the shared entries re-opened; that also covers worktrees created after this session started.
      // A worker's `gh` and `git push` read the agent's credential directories, but Claude Code folds the `Read` deny rules below into the
      // sandbox's read denial, so without the re-open here every `gh` call fails with `operation not permitted` (E2E run 2); the Read tool stays denied.
      filesystem: { denyRead: [...new Set([...areas, ...denyRead])], allowRead: [cwd, ...readable, ...router ? [] : agentSecrets], denyWrite,
        ...options.cacheDir ? { allowWrite: [options.cacheDir] } : {} },
      // No `allowLocalBinding`: off, sandboxed commands on macOS cannot connect to localhost, where the management API listens
      // (settings-reference `sandbox.network.allowLocalBinding`).
      network: { allowedDomains: [...options.allowedDomains ?? DEFAULT_ALLOWED_DOMAINS] },
    },
    permissions: {
      blockWritesOutsideWorkingDirectories: true,
      // Deny rules win over allow rules whatever their specificity (permissions "Rules are evaluated in order"), and a `!` deny rule
      // does not carve an own worktree out of a `//` area deny either (measured, docs/evidence/w5-sandbox-writes.md), so the Read tool
      // gets the area's entries one by one: two rules per worktree that exists when the session starts, and a worktree created later
      // is fenced only by the sandbox until the session restarts. Removing ended Tickets' worktrees keeps the list short.
      deny: [...[...new Set([...readFence, ...denyRead, ...agentSecrets])].flatMap(readDenyRules), ...denyWrite.flatMap(editDenyRules)],
    },
  }
}
