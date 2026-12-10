/** Takeover: a person works in a ticket's Session with `claude --resume`, so the host closes the process and holds Input delivery. */
import { afterEach, expect, it, vi } from 'vitest'
import { sessionUuid } from '../src/backend/ids.ts'
import { KV } from '../src/kv.ts'
import { callApi, createRuntime, feishu, startRuntime, type Host } from './fixtures/runtime.ts'
import { feishuKind } from '../src/sources/feishu.ts'
import { githubKind } from '../src/sources/github.ts'
import { testMachine } from './fixtures/deployment.ts'
import type { Subprocess } from '../src/infra/subprocess.ts'

let h: Host | undefined
afterEach(async () => { await h?.stop(); h = undefined })
const followup = (id: string, text: string) => feishu(id, text, { mentions: [], root_id: 'om_1', parent_id: 'om_1' })
const takeover = (host: Host, ticketId: string, on: unknown) => host.api('POST', `tickets/${ticketId}/takeover`, { on })
const page = async (host: Host, ticketId: string) => (await host.api('GET', `tickets/${ticketId}`)).body

it('refuses a takeover of a ticket that does not exist or a body without a boolean', async () => {
  h = await startRuntime()
  const { ticket } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  expect(await takeover(h, 'nope', true)).toMatchObject({ status: 404, body: { error: 'Ticket not found' } })
  expect(await takeover(h, ticket.id, 'yes')).toMatchObject({ status: 400 })
  expect(h.runtime.store.get(KV.executor.takeover(ticket.id))).toBeUndefined()
})

it('lets a running turn end before closing the Session, and shows the pending state and the resume command meanwhile', async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  const handle = h.handles.get(sessionId)!
  expect(handle.status()).toBe('running')
  expect(await takeover(h, ticket.id, true)).toEqual({ status: 200, body: { on: true, pending: true } })
  expect(handle.close).not.toHaveBeenCalled()
  expect(await page(h, ticket.id)).toMatchObject({ takeover: { on: true, pending: true, resumeId: sessionUuid(sessionId) } })
  await h.endTurn(sessionId)
  await vi.waitFor(() => expect(handle.close).toHaveBeenCalledTimes(1))
  expect(handle.status()).toBe('closed')
  expect(await page(h, ticket.id)).toMatchObject({ takeover: { on: true, pending: false } })
  expect(h.runtime.store.get(KV.executor.takeover(ticket.id))).toBe(true)
})

it('holds Inputs while taken over, starts no process for them, and delivers them in a resumed Session once released', async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  await h.endTurn(sessionId)
  const handle = h.handles.get(sessionId)!
  expect(await takeover(h, ticket.id, true)).toEqual({ status: 200, body: { on: true, pending: true } })
  await vi.waitFor(() => expect(handle.close).toHaveBeenCalledTimes(1))
  const opened = h.opened.length
  h.deliveries.mockClear()
  const message = followup('2', '顺便把标题也改了')
  h.runtime.receive(message)
  await h.runtime.idle()
  expect(h.relays(sessionId)).toEqual([])
  expect(h.opened).toHaveLength(opened)
  expect(h.runtime.store.tickets.get(ticket.id)!.undelivered).toHaveLength(1)
  expect(await page(h, ticket.id)).toMatchObject({ takeover: { on: true, pending: false } })

  expect(await takeover(h, ticket.id, false)).toEqual({ status: 200, body: { on: false, pending: false } })
  await vi.waitFor(() => expect(h!.relays(sessionId)).toEqual([expect.objectContaining({ trigger_id: message.id })]))
  expect(h.opened).toHaveLength(opened + 1)
  expect(h.runtime.store.tickets.get(ticket.id)!.undelivered).toEqual([])
  expect(h.runtime.store.get(KV.executor.takeover(ticket.id))).toBeUndefined()
})

it('keeps the takeover across a restart: Inputs that arrive afterwards still wait until it is released', async () => {
  h = await startRuntime()
  const { ticket, sessionId } = await h.acceptedTicket(feishu('1', '@bot 修一下回归'))
  await h.endTurn(sessionId)
  await takeover(h, ticket.id, true)
  await vi.waitFor(() => expect(h!.handles.get(sessionId)!.close).toHaveBeenCalledTimes(1))
  await h.runtime.stop()
  const next = createRuntime({ backend: h.backend, subprocess: h.subprocess as unknown as Subprocess, machine: testMachine({ stateDir: h.directory }) })
  try {
    await next.ready
    next.sources.register(feishuKind); next.sources.register(githubKind)
    expect(next.executor.takenOver(ticket.id)).toBe(true)
    expect(await callApi(next, 'GET', `tickets/${ticket.id}`)).toMatchObject({ body: { takeover: { on: true, pending: false } } })
    h.deliveries.mockClear()
    const opened = h.opened.length
    const message = followup('2', '顺便把标题也改了')
    next.receive(message)
    await next.idle()
    expect(next.store.tickets.get(ticket.id)!.undelivered).toHaveLength(1)
    expect(h.relays(sessionId)).toEqual([])
    expect(h.opened).toHaveLength(opened)

    expect(await callApi(next, 'POST', `tickets/${ticket.id}/takeover`, { on: false })).toEqual({ status: 200, body: { on: false, pending: false } })
    await vi.waitFor(() => expect(h!.relays(sessionId)).toEqual([expect.objectContaining({ trigger_id: message.id })]))
    expect(next.store.tickets.get(ticket.id)!.undelivered).toEqual([])
  } finally { await next.stop() }
})
