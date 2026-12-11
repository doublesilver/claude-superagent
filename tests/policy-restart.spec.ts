import { afterEach, expect, it } from 'vitest'
import { policyVersion } from '../src/policy.ts'
import { startRuntime, type Host } from './fixtures/runtime.ts'

let host: Host
afterEach(async () => { await host.stop() })

const policyVersionOf = (text: string) => /Policy version (\S+);/.exec(text)?.[1]
/** `startRuntime` edits the Policy after the main Session opened, so one delivery brings the Session up to the saved Policy; its turn is then ended. */
const settle = async () => {
  const { runtime, endTurn } = host
  await runtime.sessions.prompt(runtime.masterId, 'prime', 'hello', 'queue')
  await endTurn(runtime.masterId)
}
const savePolicyRules = async (enabled: string[]) => {
  const { runtime } = host
  const policy = runtime.store.settings().policy
  await runtime.settings.save('policy', { ...policy, rules: policy.rules.map(rule => ({ ...rule, enabled: enabled.includes(rule.id) })) }, runtime.store.blockRevision('policy'), 'panel')
  await runtime.idle()
}

it('restarts an idle main Session with the saved Policy at its next delivery, since the system prompt carries the Policy', async () => {
  host = await startRuntime()
  await settle()
  const { runtime, specs, handles } = host
  const first = handles.get(runtime.masterId)!
  const before = policyVersionOf(specs.get(runtime.masterId)!.systemPrompt.text)
  expect(before).toBe(policyVersion(runtime.store.settings()))
  await savePolicyRules(['copy'])
  const after = policyVersion(runtime.store.settings())
  expect(after).not.toBe(before)
  await runtime.sessions.prompt(runtime.masterId, 'after-save', 'hello', 'queue')
  expect(first.close).toHaveBeenCalled()
  expect(handles.get(runtime.masterId)).not.toBe(first)
  expect(policyVersionOf(specs.get(runtime.masterId)!.systemPrompt.text)).toBe(after)
})

it('keeps a main Session that has a running turn on the Policy it started with, and leaves one alone when the Policy did not change', async () => {
  host = await startRuntime()
  await settle()
  const { runtime, specs, handles } = host
  const first = handles.get(runtime.masterId)!
  // A save that changes nothing about the Policy does not restart.
  await runtime.sessions.prompt(runtime.masterId, 'plain', 'hello', 'queue')
  expect(handles.get(runtime.masterId)).toBe(first)
  // The turn that message started is still open: a Policy change waits for it to end.
  expect(first.status()).toBe('running')
  const started = policyVersionOf(specs.get(runtime.masterId)!.systemPrompt.text)
  await savePolicyRules(['copy'])
  await runtime.sessions.prompt(runtime.masterId, 'during', 'more', 'queue')
  expect(handles.get(runtime.masterId)).toBe(first)
  expect(policyVersionOf(specs.get(runtime.masterId)!.systemPrompt.text)).toBe(started)
})
