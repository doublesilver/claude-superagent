/** The worker and router profiles keep what cordis.patch.yml configured for DSH. */
import { describe, expect, it } from 'vitest'
import { ROUTER_PROFILE, WORKER_PROFILE, blockedCommandRules, profileEnv, profileFor, roleOptions, withBlockedCommands } from '../src/backend/profiles.ts'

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
})
