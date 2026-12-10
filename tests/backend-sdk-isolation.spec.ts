/** The SDK backend passes the CLI backend's isolation settings through the SDK's `settings` option (H4). */
import type { Options } from '@anthropic-ai/claude-agent-sdk'
import { expect, it } from 'vitest'
import { SdkBackend, type QueryFn } from '../src/backend/sdk.ts'
import { specFor } from './fixtures/backend-contract.ts'

/** A query that records its options and never yields, so no model call and no turn happen. */
function recording(): { calls: Options[]; query: QueryFn } {
  const calls: Options[] = []
  const query: QueryFn = ({ options }) => {
    calls.push(options)
    return { interrupt: async () => {}, stopTask: async () => {}, close: () => {}, async *[Symbol.asyncIterator]() { await new Promise(() => {}) } }
  }
  return { calls, query }
}

it('gives every SDK session the sandbox, the write block, the deny rules and the host allowlist, with its own working directory', async () => {
  const { calls, query } = recording()
  const backend = new SdkBackend({ query, sessionInfo: async () => undefined, isolation: { stateDir: '/srv/state', claudeConfigDir: '/home/u/.claude', home: '/home/u',
    denyRead: ['/home/u/.config/claude-superagent/config.json', '/srv/state/run'], denyWrite: ['/opt/claude-superagent'], allowedDomains: ['github.com'] } })
  await backend.open(specFor('worker-t1'), [], new AbortController().signal)
  const settings = calls[0]!.settings as any
  expect(settings).not.toHaveProperty('hooks')
  expect(settings.sandbox).toMatchObject({ enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false, network: { allowedDomains: ['github.com'] } })
  expect(settings.sandbox.filesystem.allowRead).toContain('/tmp/work')
  expect(settings.sandbox.filesystem.denyRead).toEqual(expect.arrayContaining(['/srv/state', '/srv/state/run', '/home/u/.ssh', '/home/u/.config/claude-superagent/config.json']))
  // The session works outside the state directory, so all of it is closed, skills included.
  expect(settings.sandbox.filesystem.denyWrite).toEqual(expect.arrayContaining(['/opt/claude-superagent', '/srv/state', '/home/u/Library/LaunchAgents']))
  expect(settings.permissions.blockWritesOutsideWorkingDirectories).toBe(true)
  // The skills directory is an added working directory of an SDK session, so only the deny keeps a worker from rewriting the skills.
  expect(settings.permissions.deny).toEqual(expect.arrayContaining(['Read(//home/u/.ssh/**)', 'Edit(//srv/state/**)', 'Edit(//opt/claude-superagent/**)']))
  await backend.dispose(0)
})

it('passes no settings when built without isolation, as in tests that drive it directly', async () => {
  const { calls, query } = recording()
  const backend = new SdkBackend({ query, sessionInfo: async () => undefined })
  await backend.open(specFor('worker-t1'), [], new AbortController().signal)
  expect(calls[0]).not.toHaveProperty('settings')
  await backend.dispose(0)
})
