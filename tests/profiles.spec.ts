/** The worker and router profiles keep what cordis.patch.yml configured for the earlier host. */
import { describe, expect, it } from 'vitest'
import { CLI_COMMON_ARGS, CLI_ISOLATION_ARGS, NO_WAIT_MAX_TIMEOUT_MS, ROUTER_PROFILE, WORKER_PROFILE, blockedCommandRules, isolationSettings, profileEnv, profileFor, readDenyRules,
  roleOptions, withBlockedCommands } from '../src/backend/profiles.ts'

describe('profiles', () => {
  it('gives the worker the work tools and every host tool', () => {
    expect(WORKER_PROFILE.builtinTools).toEqual(['Bash', 'Read', 'Write', 'Edit', 'Glob', 'Grep', 'WebSearch', 'Skill', 'TodoWrite', 'Agent'])
    expect(WORKER_PROFILE.allowedTools).toEqual([...WORKER_PROFILE.builtinTools, 'mcp__sa__*'])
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
    const settings = isolationSettings({ hookCommand: 'node hook.js --cap-ms 5000', denyPaths: ['/a', '/b', '/a'] }) as any
    expect(settings.sandbox).toEqual({ enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false, filesystem: { denyRead: ['/a', '/b'] } })
    expect(settings.permissions.deny).toEqual(['Read(//a)', 'Read(//a/**)', 'Read(//b)', 'Read(//b/**)'])
    expect(settings.hooks.PreToolUse).toEqual([{ matcher: 'Bash', hooks: [{ type: 'command', command: 'node hook.js --cap-ms 5000' }] }])
  })
})
