/** A `Sessions` on a `FakeBackend` and a real temporary `Store`, with prompts, effects and health stubbed. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { vi, type Mock, type MockInstance } from 'vitest'
import { FakeBackend } from '../../src/backend/fake.ts'
import type { Ticket } from '../../src/core/index.ts'
import { defaultPrompts, type PromptVersion } from '../../src/app/prompts.ts'
import { Sessions, type SessionsHost } from '../../src/app/sessions.ts'
import { Store } from '../../src/app/store.ts'

export const WORKER = 'worker-t1'
export const MASTER = 'orchestrator-m'
const ticket = (id: string): Ticket => ({
  id, title: id, decisionId: '', mandate: { strength: 'explicit', policyVersion: '', basis: { via: 'listed' }, actor: { source: 'x', id: '' }, scope: '' },
  channels: [], assignments: [{ id: `${id}-0`, createdAt: '', state: 'running' }], inputs: [], undelivered: [], createdAt: '', updatedAt: '',
  origin: { triggerId: '', triggerIds: [] } })

/** Everything a spec needs to drive and inspect `Sessions`. */
export function sessionsFixture(directory = mkdtempSync(join(tmpdir(), 'sessions-'))) {
  const backend = new FakeBackend()
  const store = new Store(join(directory, 'orchestrator.sqlite'))
  store.tickets.save(ticket('t1'))
  let current: PromptVersion = { revision: 1, previousRevision: null, savedAt: '', source: 'test', config: { ...defaultPrompts(), skills: { custom: 'Custom skill body' } } }
  const versions = new Map([[1, current]])
  const prompts: SessionsHost['prompts'] = { current: () => current, version: revision => versions.get(revision)!,
    compose: (config, role) => `composed ${role} for revision ${current.revision}`, skills: config => [['github', 'GitHub skill body'], ...Object.keys(config.skills).map((name): [string, string] => [name, config.skills[name]!])] }
  type AnyFn = Mock<(...args: any[]) => any>
  const effects: { enqueue: AnyFn, handle: AnyFn, idle: Mock<() => Promise<void>>, pending: Mock<() => boolean> } = { enqueue: vi.fn(), handle: vi.fn(), idle: vi.fn(async () => {}), pending: vi.fn(() => false) }
  const health: { get: AnyFn, set: AnyFn, release: AnyFn } = { get: vi.fn(), set: vi.fn(), release: vi.fn() }
  const lifetime = new AbortController()
  const host: SessionsHost = { backend, store, prompts, effects, health, masterId: MASTER, lifetime: lifetime.signal, stateDir: directory,
    closing: () => false, models: () => ({ orchestrator: 'opus', worker: 'sonnet' }), env: () => ({ PATH: '/usr/bin' }), environment: () => [],
    tools: () => [] }
  const open: MockInstance<FakeBackend['open']> = vi.spyOn(backend, 'open')
  const make = (overrides: Partial<SessionsHost> = {}) => new Sessions({ ...host, ...overrides })
  /** Saves a new prompt revision, as the prompts editor does. */
  const savePrompt = (): PromptVersion => {
    current = { ...current, revision: current.revision + 1, previousRevision: current.revision }
    versions.set(current.revision, current)
    return current
  }
  return { directory, backend, store, host, effects, health, lifetime, open, make, savePrompt, cleanup: () => { lifetime.abort(); store.close(); rmSync(directory, { recursive: true, force: true }) } }
}
