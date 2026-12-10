import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { resolveRoleModel } from '../src/app/role-models.ts'
import { KV } from '../src/kv.ts'
import type { SessionSpec } from '../src/backend/types.ts'
import { MASTER, WORKER, sessionsFixture } from './fixtures/sessions.ts'

const fixtures: ReturnType<typeof sessionsFixture>[] = []
afterEach(() => { for (const fixture of fixtures.splice(0)) fixture.cleanup() })
function fixture() {
  const f = sessionsFixture()
  fixtures.push(f)
  return f
}
const lastSpec = (f: ReturnType<typeof sessionsFixture>): SessionSpec => f.open.mock.calls.at(-1)![0]
const skillFile = (f: ReturnType<typeof sessionsFixture>, spec: SessionSpec, name: string) => join(spec.skillsDir, '.claude', 'skills', name, 'SKILL.md')

it('uses the configured default model when no model is saved, and the saved model and effort otherwise', () => {
  expect(resolveRoleModel(null, 'opus')).toEqual({ model: 'opus' })
  expect(resolveRoleModel({ provider: 'deepseek', model: 'sonnet' }, 'opus')).toEqual({ model: 'sonnet' })
  expect(resolveRoleModel({ provider: 'x', model: 'claude-opus-4-1', reasoningEffort: 'xhigh' }, 'opus')).toEqual({ model: 'claude-opus-4-1', effort: 'xhigh' })
  expect(() => resolveRoleModel({ provider: 'x', model: 'opus', reasoningEffort: 'minimal' }, 'opus')).toThrow('Unknown effort minimal')
})

it('starts each role on its role model: the settings value, else the configuration default', async () => {
  const f = fixture()
  const sessions = f.make()
  await sessions.ensure(MASTER, '/tmp/state', 'orchestrator', 'orchestrator')
  expect(lastSpec(f)).toMatchObject({ key: MASTER, role: 'orchestrator', model: 'opus', title: 'orchestrator' })
  expect(lastSpec(f).effort).toBeUndefined()
  await sessions.ensure(WORKER, '/tmp/work', 'T1', 'worker')
  expect(lastSpec(f)).toMatchObject({ key: WORKER, role: 'worker', model: 'sonnet', cwd: '/tmp/work' })
  // Saved models of both roles.
  const saved = f.make({ store: Object.assign(Object.create(f.store), { settings: () => ({ ...f.store.settings(),
    eval: { ...f.store.settings().eval, model: { provider: 'p', model: 'haiku', reasoningEffort: 'low' } },
    executor: { ...f.store.settings().executor, model: { provider: 'p', model: 'opus', reasoningEffort: 'high' } } }) }) })
  await f.backend.dispose(0)
  await saved.ensure(MASTER, '/tmp/state', 'orchestrator', 'orchestrator')
  expect(lastSpec(f)).toMatchObject({ model: 'haiku', effort: 'low' })
  await saved.ensure(WORKER, '/tmp/work', 'T1', 'worker')
  expect(lastSpec(f)).toMatchObject({ model: 'opus', effort: 'high' })
})

it('replaces the system prompt for the orchestrator and appends to Claude Code\'s for a worker, with the revision in both', async () => {
  const f = fixture()
  const sessions = f.make()
  await sessions.ensure(MASTER, '/tmp/state', 'orchestrator', 'orchestrator')
  const master = lastSpec(f)
  expect(master.systemPrompt).toMatchObject({ mode: 'replace', revision: 1 })
  expect(master.systemPrompt.text).toContain('[claude-superagent prompt revision 1]')
  expect(master.systemPrompt.text).toContain('composed orchestrator for revision 1')
  // How host tools are named is said once, in the shared prompt part (prompts/shared.md), not again around it.
  expect(master.systemPrompt.text).not.toContain('mcp__sa__')
  expect(master.profile.backgroundTasks).toBe(false)
  expect(master.env).toMatchObject({ PATH: '/usr/bin', CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1', BASH_DEFAULT_TIMEOUT_MS: '5000' })
  await sessions.ensure(WORKER, '/tmp/work', 'T1', 'worker')
  const worker = lastSpec(f)
  expect(worker.systemPrompt).toMatchObject({ mode: 'append', revision: 1 })
  expect(worker.systemPrompt.text).toContain('composed worker for revision 1')
  expect(worker.profile.backgroundTasks).toBe(true)
})

it('refuses a worker session without a ticket', async () => {
  const f = fixture()
  await expect(f.make().ensure('worker-missing', '/tmp/work', 'T', 'worker')).rejects.toThrow('No ticket')
})

it('writes the revision\'s skills as files under <stateDir>/skills/r<revision>/.claude/skills', async () => {
  const f = fixture()
  await f.make().ensure(WORKER, '/tmp/work', 'T1', 'worker')
  const spec = lastSpec(f)
  expect(spec.skillsDir).toBe(join(f.directory, 'skills', 'r1'))
  const text = readFileSync(skillFile(f, spec, 'dsh-superagent-custom'), 'utf8')
  expect(text).toMatch(/^---\nname: dsh-superagent-custom\ndescription: "Custom skill body"\n---\n\nCustom skill body\n$/)
  expect(existsSync(skillFile(f, spec, 'dsh-superagent-github'))).toBe(true)
})

it('gives a session the new revision at its next start after a prompt save, keeping the earlier revision readable', async () => {
  const f = fixture()
  const sessions = f.make()
  const first = await sessions.ensure(WORKER, '/tmp/work', 'T1', 'worker')
  expect(sessions.promptVersion(WORKER).revision).toBe(1)
  f.savePrompt()
  // A running or idle session keeps what it started with until its process starts again.
  expect(await sessions.ensure(WORKER, '/tmp/work', 'T1', 'worker')).toBe(first)
  expect(sessions.promptVersion(WORKER).revision).toBe(1)
  await first.close({ graceMs: 0 })
  await sessions.ensure(WORKER, '/tmp/work', 'T1', 'worker')
  expect(lastSpec(f).systemPrompt).toMatchObject({ revision: 2 })
  expect(lastSpec(f).systemPrompt.text).toContain('composed worker for revision 2')
  expect(lastSpec(f).skillsDir).toBe(join(f.directory, 'skills', 'r2'))
  expect(sessions.promptVersion(WORKER).revision).toBe(2)
  expect(f.store.get(KV.sessions.prompts(WORKER))).toEqual([1, 2])
  expect([sessions.mayRead(WORKER, 1), sessions.mayRead(WORKER, 2), sessions.mayRead(WORKER, 3)]).toEqual([true, true, false])
  expect(sessions.status()).toMatchObject({ revision: 2, sessions: [{ sessionId: WORKER, revision: 2 }] })
})

it('restarts an idle session for the new revision when its next message arrives, but not one with a running turn or background task', async () => {
  const f = fixture()
  const sessions = f.make()
  const first = await sessions.ensure(WORKER, '/tmp/work', 'T1', 'worker')
  f.savePrompt()
  await sessions.prompt(WORKER, 'request', 'hello', 'queue')
  const second = f.backend.get(WORKER)!
  expect(second).not.toBe(first)
  expect(first.status()).toBe('closed')
  expect(lastSpec(f).systemPrompt.revision).toBe(2)
  await second.whenIdle()
  // A background task keeps the process.
  f.backend.script(WORKER, [{ tasks: [{ id: 'job', afterTurn: true }] }])
  await sessions.prompt(WORKER, 'two', 'again', 'queue')
  await second.whenIdle()
  expect(second.runningTasks()).toHaveLength(1)
  f.savePrompt()
  await sessions.prompt(WORKER, 'three', 'more', 'queue')
  expect(f.backend.get(WORKER)).toBe(second)
  // An inject does not restart anything.
  f.backend.finishTask(WORKER, 'job')
  await sessions.prompt(WORKER, 'note', 'fyi', { inject: 'note' })
  expect(f.backend.get(WORKER)).toBe(second)
})
