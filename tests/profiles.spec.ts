/** The worker and router profiles keep what cordis.patch.yml configured for the earlier host. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CLI_COMMON_ARGS, CLI_ISOLATION_ARGS, DEFAULT_ALLOWED_DOMAINS, NO_WAIT_MAX_TIMEOUT_MS, ROUTER_PROFILE, WORKER_PROFILE, blockedCommandRules, cacheEnv, isolationSettings,
  profileEnv, profileFor, readDenyRules, roleOptions, sessionCacheDir, sessionTmpDir, withBlockedCommands } from '../src/backend/profiles.ts'

describe('profiles', () => {
  it('gives the worker the work tools and every host tool', () => {
    expect(WORKER_PROFILE.builtinTools).toEqual(['Bash', 'Read', 'Write', 'Edit', 'Glob', 'Grep', 'WebSearch', 'Skill', 'TodoWrite', 'Agent'])
    expect(WORKER_PROFILE.allowedTools).toHaveLength(WORKER_PROFILE.builtinTools.length + 1)
  })
  it('keeps the router read-only: no Write, Edit or Agent', () => {
    expect(ROUTER_PROFILE.builtinTools).toEqual(['Bash', 'Read', 'Skill'])
    expect(ROUTER_PROFILE.allowedTools).toEqual(['Bash', 'Read', 'Skill', 'mcp__sa__*'])
  })
  it('never asks a person: dontAsk for both', () => {
    expect(WORKER_PROFILE.permissionMode).toBe('dontAsk')
    expect(ROUTER_PROFILE.permissionMode).toBe('dontAsk')
  })
  it('caps foreground commands at 5 seconds for both and forbids background work and waiting only for the router', () => {
    expect(WORKER_PROFILE.bashForegroundCapMs).toBe(5000)
    expect(ROUTER_PROFILE.bashForegroundCapMs).toBe(5000)
    expect([WORKER_PROFILE.backgroundTasks, WORKER_PROFILE.noWaitGuard]).toEqual([true, false])
    expect([ROUTER_PROFILE.backgroundTasks, ROUTER_PROFILE.noWaitGuard]).toEqual([false, true])
  })
  it('derives env from the profile', () => {
    expect(profileEnv(WORKER_PROFILE)).toEqual({ BASH_DEFAULT_TIMEOUT_MS: '5000' })
    expect(profileEnv(ROUTER_PROFILE)).toEqual({ BASH_DEFAULT_TIMEOUT_MS: '5000', CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1' })
  })
  it('turns blocked command names into exact and argument deny rules without duplicates, and leaves the base profile alone', () => {
    expect(blockedCommandRules(['curl', 'curl', 'ssh'])).toEqual(['Bash(curl)', 'Bash(curl *)', 'Bash(ssh)', 'Bash(ssh *)'])
    expect(withBlockedCommands(WORKER_PROFILE, ['curl']).disallowedTools).toEqual(['Bash(curl)', 'Bash(curl *)'])
    expect(WORKER_PROFILE.disallowedTools).toEqual([])
  })
  it('selects by role; the router replaces the system prompt and a worker appends', () => {
    expect(profileFor('orchestrator')).toBe(ROUTER_PROFILE)
    expect(profileFor('worker')).toBe(WORKER_PROFILE)
    expect(roleOptions('orchestrator').systemPromptMode).toBe('replace')
    expect(roleOptions('worker').systemPromptMode).toBe('append')
  })
  it('keeps the W0 flag table: stream-json in and out, strict MCP, no setting sources, never prompting', () => {
    expect(CLI_COMMON_ARGS).toEqual(['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'])
    expect(CLI_ISOLATION_ARGS).toEqual(['--strict-mcp-config', '--setting-sources', '', '--permission-mode', 'dontAsk', '--permission-prompts', 'none'])
    expect(roleOptions('worker')).toMatchObject({ systemPromptSnapshot: false, permissionPrompts: 'none', settingSources: [] })
    expect(NO_WAIT_MAX_TIMEOUT_MS).toBe(30_000)
  })
  it('denies Read for a path and everything under it with the double-slash absolute form', () => {
    expect(readDenyRules('/home/u/.aws')).toEqual(['Read(//home/u/.aws)', 'Read(//home/u/.aws/**)'])
    expect(readDenyRules('/home/u/dir/')).toEqual(['Read(//home/u/dir/)', 'Read(//home/u/dir/**)'])
  })
  it('combines sandbox denyRead and Read deny rules, forbids unsandboxed commands, and installs the hook (W0 #7: any one alone leaks)', () => {
    const settings = isolationSettings({ ...BASE, hookCommand: 'node hook.js --cap-ms 5000', denyRead: ['/a', '/b', '/a'] }) as any
    expect(settings.sandbox).toMatchObject({ enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false })
    expect(settings.sandbox.filesystem.denyRead).toEqual(expect.arrayContaining(['/a', '/b']))
    expect(settings.sandbox.filesystem.denyRead.filter((path: string) => path === '/a')).toHaveLength(1)
    expect(settings.permissions.deny).toEqual(expect.arrayContaining(['Read(//a)', 'Read(//a/**)', 'Read(//b)', 'Read(//b/**)']))
    expect(settings.hooks.PreToolUse).toEqual([{ matcher: 'Bash', hooks: [{ type: 'command', command: 'node hook.js --cap-ms 5000' }] }])
    expect(isolationSettings(BASE)).not.toHaveProperty('hooks')
  })
})

/** A state directory laid out as the host writes it: the database, `run/`, shims, git config, skills, and two tickets' worktrees. */
function stateFixture(): { root: string; state: string; home: string; own: string; other: string } {
  const root = mkdtempSync(join(tmpdir(), 'isolation-'))
  dirs.push(root)
  const state = join(root, 'state'), home = join(root, 'home')
  for (const dir of ['run', 'worker-bin', 'skills/r1', 'plugins/worker-t1', 'work/t1-own', 'work/t2-other']) mkdirSync(join(state, dir), { recursive: true })
  for (const file of ['orchestrator.sqlite', 'orchestrator.sqlite-wal', 'worker-gitconfig']) writeFileSync(join(state, file), '')
  mkdirSync(home)
  return { root, state, home, own: join(state, 'work', 't1-own'), other: join(state, 'work', 't2-other') }
}
const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })
const BASE = { cwd: '/srv/state/work/t1', stateDir: '/srv/state', claudeConfigDir: '/home/u/.claude', home: '/home/u' }

describe('isolation settings', () => {
  it('limits the file tools to the working directory and pre-approves Write and Edit only there (C1)', () => {
    expect(WORKER_PROFILE.allowedTools).toEqual(['Bash', 'Read', 'Write(*)', 'Edit(*)', 'Glob', 'Grep', 'WebSearch', 'Skill', 'TodoWrite', 'Agent', 'mcp__sa__*'])
    expect(WORKER_PROFILE.allowedTools).not.toContain('Write')
    expect(WORKER_PROFILE.allowedTools).not.toContain('Edit')
    expect((isolationSettings(BASE) as any).permissions.blockWritesOutsideWorkingDirectories).toBe(true)
  })
  it('denies writes to the installation, the LaunchAgents, Claude Code settings and hooks, and the configuration file, by Edit rule and sandbox alike (C1)', () => {
    const settings = isolationSettings({ ...BASE, denyWrite: ['/opt/claude-superagent', '/home/u/.config/claude-superagent/config.json'] }) as any
    for (const path of ['/opt/claude-superagent', '/home/u/.config/claude-superagent/config.json', '/home/u/Library/LaunchAgents', '/home/u/.claude/settings.json',
      '/home/u/.claude/settings.local.json', '/home/u/.claude/hooks', '/home/u/.claude/plugins', '/home/u/.claude/skills', '/home/u/.claude.json']) {
      expect(settings.sandbox.filesystem.denyWrite).toContain(path)
      expect(settings.permissions.deny).toContain(`Edit(/${path}/**)`)
      expect(settings.permissions.deny).toContain(`Edit(/${path})`)
    }
  })
  it('lets a worker write and read only its own worktree inside the state directory, never the database, run/, shims, git config, skills or other worktrees (C1, H1, H2)', () => {
    const f = stateFixture()
    const settings = isolationSettings({ cwd: f.own, stateDir: f.state, claudeConfigDir: join(f.home, '.claude'), home: f.home }) as any
    const writes: string[] = settings.sandbox.filesystem.denyWrite
    for (const name of ['orchestrator.sqlite', 'orchestrator.sqlite-wal', 'orchestrator.sqlite-shm', 'run', 'worker-bin', 'worker-gitconfig', 'skills', 'plugins', 'router-cwd']) {
      expect(writes).toContain(join(f.state, name))
      expect(settings.permissions.deny).toContain(`Edit(/${join(f.state, name)}/**)`)
    }
    expect(writes).toContain(f.other)
    // Nothing that holds the worker's own directory is denied, or the deny would win over its own writes.
    for (const path of [...writes, ...settings.sandbox.filesystem.denyRead.filter((path: string) => path !== f.state)]) expect(f.own.startsWith(path)).toBe(false)
    // Sandboxed commands: the whole state directory is unreadable, re-opened for the worktree and for what git, the shims and skills need.
    expect(settings.sandbox.filesystem.denyRead).toContain(f.state)
    expect(settings.sandbox.filesystem.allowRead).toEqual(expect.arrayContaining([f.own, join(f.state, 'worker-bin'), join(f.state, 'worker-gitconfig'), join(f.state, 'skills'), join(f.state, 'plugins')]))
    expect(settings.sandbox.filesystem.allowRead).not.toContain(join(f.state, 'run'))
    // The Read tool: the database, run/ and the other worktree are denied; the worktree itself is not.
    for (const path of [join(f.state, 'orchestrator.sqlite'), join(f.state, 'run'), f.other]) expect(settings.permissions.deny).toContain(`Read(/${path}/**)`)
    expect(settings.permissions.deny.some((rule: string) => rule.startsWith(`Read(/${f.own}`) || rule === `Read(/${f.state})` || rule === `Read(/${join(f.state, 'work')})`)).toBe(false)
  })
  it('gives the orchestrator a dedicated directory: everything else in the state directory is denied to it (H1)', () => {
    const f = stateFixture()
    const cwd = join(f.state, 'router-cwd')
    mkdirSync(cwd)
    const settings = isolationSettings({ cwd, stateDir: f.state, claudeConfigDir: join(f.home, '.claude'), home: f.home }) as any
    for (const name of ['orchestrator.sqlite', 'worker-gitconfig', 'skills', 'work']) expect(settings.sandbox.filesystem.denyWrite).toContain(join(f.state, name))
    expect(settings.sandbox.filesystem.denyWrite).not.toContain(cwd)
    expect(settings.sandbox.filesystem.denyWrite).not.toContain(f.state)
  })
  it('denies a worker the other tickets\' worktrees when the execution root is outside the state directory, but never the home directory (H2)', () => {
    const f = stateFixture()
    const root = join(f.root, 'tickets')
    for (const name of ['a', 'b']) mkdirSync(join(root, name), { recursive: true })
    const settings = isolationSettings({ cwd: join(root, 'a'), stateDir: f.state, claudeConfigDir: join(f.home, '.claude'), home: f.home }) as any
    expect(settings.sandbox.filesystem.denyRead).toContain(root)
    expect(settings.sandbox.filesystem.allowRead).toContain(join(root, 'a'))
    expect(settings.permissions.deny).toContain(`Read(/${join(root, 'b')}/**)`)
    const inHome = isolationSettings({ cwd: join(f.home, 'ticket'), stateDir: f.state, claudeConfigDir: join(f.home, '.claude'), home: f.home }) as any
    expect(inHome.sandbox.filesystem.denyRead).not.toContain(f.home)
  })
  it('denies reading the built-in secret locations: gh, lark-cli, ssh, aws, ~/.config/claude and the Claude Code credentials (H2)', () => {
    const settings = isolationSettings(BASE) as any
    for (const path of ['/home/u/.config/gh', '/home/u/.lark-cli', '/home/u/.ssh', '/home/u/.aws', '/home/u/.config/claude', '/home/u/.claude/.credentials*', '/srv/state/run']) {
      expect(settings.sandbox.filesystem.denyRead).toContain(path)
      expect(settings.permissions.deny).toContain(`Read(/${path}/**)`)
    }
  })
  it('allows the GitHub archive and release download hosts by default (NEW-8)', () => {
    expect(DEFAULT_ALLOWED_DOMAINS).toEqual(expect.arrayContaining(['codeload.github.com', 'objects.githubusercontent.com']))
  })
  it('lets sandboxed commands write the session\'s package manager caches, where the env points npm, pnpm, pip, uv, Yarn and Go (NEW-2, R3-2, measured in docs/evidence/w5)', () => {
    const dir = sessionCacheDir('worker-t1')
    expect(dir).toBe(join(tmpdir(), 'claude-superagent-cache', 'worker-t1'))
    expect(cacheEnv(dir)).toEqual({ npm_config_cache: join(dir, 'npm'), PIP_CACHE_DIR: join(dir, 'pip'), YARN_CACHE_FOLDER: join(dir, 'yarn'),
      pnpm_config_store_dir: join(dir, 'pnpm', 'store'), pnpm_config_cache_dir: join(dir, 'pnpm', 'cache'), UV_CACHE_DIR: join(dir, 'uv'),
      GOMODCACHE: join(dir, 'go', 'mod'), GOCACHE: join(dir, 'go', 'build') })
    // Measured (w5): pnpm 11 reads only pnpm_config_*, and npm warns about an npm_config_store_dir. XDG_CACHE_HOME would also move
    // corepack's cache, so corepack would download pnpm again in every session, which failed inside the sandbox. CARGO_HOME also holds
    // cargo's configuration, credentials and installed binaries, so it stays the operator's (docs/006).
    for (const name of ['XDG_CACHE_HOME', 'npm_config_store_dir', 'CARGO_HOME']) expect(cacheEnv(dir)).not.toHaveProperty(name)
    expect((isolationSettings({ ...BASE, cacheDir: dir }) as any).sandbox.filesystem.allowWrite).toEqual([dir])
    expect((isolationSettings(BASE) as any).sandbox.filesystem).not.toHaveProperty('allowWrite')
  })
  it('names a session\'s cache directory like its run files: the key when plainly safe, else sanitised with a hash, so keys never share one (R3-4)', () => {
    const root = join(tmpdir(), 'claude-superagent-cache')
    expect(sessionCacheDir('worker-a/../b')).toMatch(new RegExp(`^${root}/worker-a_\\.\\._b\\+[0-9a-f]{8}$`))
    const alike = ['worker-a/b', 'worker-a_b', 'worker-a:b', 'Worker-A_b', 'worker-A_b'].map(sessionCacheDir)
    expect(new Set(alike.map(dir => dir.toLowerCase())).size).toBe(alike.length)
    for (const dir of alike) expect(dir.startsWith(`${root}/`)).toBe(true)
  })
  it('gives each session a short temporary root of its own for CLAUDE_CODE_TMPDIR, so its sandbox does not share /tmp/claude-<uid> (R3-5)', () => {
    const dir = sessionTmpDir('worker-t1', '/srv/state')
    // A 25-character override kept its own $TMPDIR on 2.1.341, a 43-character one fell back to the shared /tmp/claude-<uid> (w5).
    expect(dir).toMatch(/^\/tmp\/csa-[0-9a-f]{12}$/)
    expect(dir.length).toBeLessThanOrEqual(25)
    expect(sessionTmpDir('worker-t1', '/srv/state')).toBe(dir)
    expect(new Set([dir, sessionTmpDir('worker-t2', '/srv/state'), sessionTmpDir('worker-t1', '/srv/other')]).size).toBe(3)
  })
  it('turns off Claude Code\'s commit trailer and PR attribution unless the configuration turns them on (E2E: the bot account authors the work)', () => {
    expect((isolationSettings(BASE) as any).attribution).toBe(false)
    expect((isolationSettings({ ...BASE, attribution: false }) as any).attribution).toBe(false)
    expect(isolationSettings({ ...BASE, attribution: true })).not.toHaveProperty('attribution')
  })
  it('takes the agent\'s credential directories from the configuration instead of the built-in two, plus GH_CONFIG_DIR and LARKSUITE_CLI_CONFIG_DIR (R3-6)', () => {
    const configured = ['/srv/agent/gh-config', '/srv/agent/lark']
    const router = isolationSettings({ ...BASE, cwd: '/srv/state/router-cwd', role: 'orchestrator', agentSecretPaths: configured, env: { GH_CONFIG_DIR: '/srv/agent/gh2' } }) as any
    for (const path of [...configured, '/srv/agent/gh2']) {
      expect(router.sandbox.filesystem.denyRead).toContain(path)
      expect(router.permissions.deny).toEqual(expect.arrayContaining([`Read(/${path})`]))
    }
    expect(JSON.stringify(router)).not.toContain('/home/u/.config/gh-agent')
  })
  it('keeps an agent credential path that equals, contains or lies inside a default or extra deny path out of allowRead, with a warning (BB-1)', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const env = { GH_CONFIG_DIR: '/home/u/.config/gh', LARKSUITE_CLI_CONFIG_DIR: '/srv/extra/inner' }
      const worker = isolationSettings({ ...BASE, denyRead: ['/srv/extra'], agentSecretPaths: ['/home/u/.ssh/agent', '/home/u', '/srv/agent/ok'], env }) as any
      expect(worker.sandbox.filesystem.allowRead).toContain('/srv/agent/ok')
      for (const path of ['/home/u/.config/gh', '/home/u/.ssh/agent', '/home/u', '/srv/extra/inner']) expect(worker.sandbox.filesystem.allowRead, path).not.toContain(path)
      expect(warn).toHaveBeenCalledTimes(4)
    } finally { warn.mockRestore() }
  })
  it('denies every session\'s Read tool the agent\'s gh and lark-cli credentials, and the orchestrator\'s sandbox too; a worker\'s gh and git push still read them', () => {
    const env = { GH_CONFIG_DIR: '/srv/agent/gh', LARKSUITE_CLI_CONFIG_DIR: 'relative/ignored' }
    const agent = ['/home/u/.config/gh-agent', '/home/u/.lark-cli-superagent', '/srv/agent/gh']
    const worker = isolationSettings({ ...BASE, env }) as any
    const router = isolationSettings({ ...BASE, cwd: '/srv/state/router-cwd', role: 'orchestrator', env }) as any
    for (const path of agent) {
      expect(worker.permissions.deny).toEqual(expect.arrayContaining([`Read(/${path})`, `Read(/${path}/**)`]))
      expect(worker.sandbox.filesystem.denyRead).not.toContain(path)
      // The Read deny rules reach the sandbox on Claude Code 2.1.341 (spike: python open() failed), so only allowRead keeps a worker's gh working.
      expect(worker.sandbox.filesystem.allowRead).toContain(path)
      expect(router.sandbox.filesystem.allowRead).not.toContain(path)
      expect(router.permissions.deny).toEqual(expect.arrayContaining([`Read(/${path})`, `Read(/${path}/**)`]))
      expect(router.sandbox.filesystem.denyRead).toContain(path)
    }
    expect(JSON.stringify(router)).not.toContain('relative/ignored')
  })
  it('lets a worker\'s sandbox reach trustd so gh can verify TLS, and keeps the orchestrator\'s closed (docs/evidence/e2e-github.md)', () => {
    // Without it every sandboxed `gh` call fails with `x509: OSStatus -26276` while git still pushes (measured on 2.1.341).
    expect((isolationSettings(BASE) as any).sandbox.enableWeakerNetworkIsolation).toBe(true)
    expect((isolationSettings({ ...BASE, cwd: '/srv/state/router-cwd', role: 'orchestrator' }) as any).sandbox).not.toHaveProperty('enableWeakerNetworkIsolation')
  })
  it('allows the GitHub, package registry and Feishu/Lark hosts by default, or the configured list, and never loopback (H3, H4)', () => {
    expect((isolationSettings(BASE) as any).sandbox.network.allowedDomains).toEqual([...DEFAULT_ALLOWED_DOMAINS])
    expect(DEFAULT_ALLOWED_DOMAINS).toEqual(expect.arrayContaining(['github.com', 'api.github.com', '*.githubusercontent.com', 'registry.npmjs.org', 'registry.yarnpkg.com',
      'pypi.org', 'files.pythonhosted.org', 'open.feishu.cn', 'open.larksuite.com']))
    const custom = isolationSettings({ ...BASE, allowedDomains: ['example.com'] }) as any
    expect(custom.sandbox.network).toEqual({ allowedDomains: ['example.com'] })
    // The management API listens on 127.0.0.1: local binding stays off (settings-reference `sandbox.network.allowLocalBinding`, default false).
    expect(custom.sandbox.network).not.toHaveProperty('allowLocalBinding')
    for (const domain of DEFAULT_ALLOWED_DOMAINS) expect(domain).not.toMatch(/localhost|^127\.|^\[/)
  })
})
