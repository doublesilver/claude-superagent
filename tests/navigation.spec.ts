// @vitest-environment jsdom
import { expect, it } from 'vitest'
import { resumeCommand, resumeUuid, sessionRoute } from '../src/navigation.ts'
import { initialLocation, parseRoute, remember, routeLabel, setupPage } from '../src/client/route.ts'
import { zh } from '../src/client/locales.ts'
import { translator } from '../src/client/i18n.ts'

const UUID = '6f0c1c1e-2f64-4a0e-9d3b-0c5a8f5d7e11'
it('routes a Session to its transcript page, which a tab remembers and labels', () => {
  expect(sessionRoute('master')).toEqual({ page: 'session', id: 'master' })
  expect(parseRoute({ page: 'session', id: 'master', query: { x: '1' } })).toEqual({ page: 'session', id: 'master' })
  expect(parseRoute({ page: 'session' })).toBeUndefined()
  expect(routeLabel(translator(zh), sessionRoute('master'))).toBe(zh.sessionTitle)
})
it('resumes the uuid the transcript entries carry, else the key when it is a uuid, and nothing otherwise', () => {
  expect(resumeUuid('master', [{ type: 'summary' }, { session_id: UUID }])).toBe(UUID)
  expect(resumeUuid('master', [{ session_id: 'not-a-uuid' }])).toBeUndefined()
  expect(resumeUuid(UUID, [])).toBe(UUID)
  expect(resumeUuid('master', [null, 5])).toBeUndefined()
  expect(resumeCommand(UUID)).toBe(`claude --resume ${UUID}`)
})
it('reopens the page this tab showed last, and the overview for a route that no longer exists', () => {
  remember({ route: { page: 'eval', query: { filter: 'stop' } }, stack: [{ page: 'overview' }] })
  expect(initialLocation()).toEqual({ route: { page: 'eval', query: { filter: 'stop' } }, stack: [{ page: 'overview' }] })
  // The Eval tab was previously named Policy; a route saved under the old name falls back to overview.
  sessionStorage.setItem('claude-superagent/route', JSON.stringify({ route: { page: 'policy' }, stack: [] }))
  expect(initialLocation()).toEqual({ route: { page: 'overview' }, stack: [] })
  sessionStorage.setItem('claude-superagent/route', JSON.stringify({ route: { page: 'trigger', id: 'github:1' }, stack: [{ page: 'policy' }, { page: 'trigger' }] }))
  expect(initialLocation().stack).toEqual([{ page: 'trigger' }])
  sessionStorage.setItem('claude-superagent/route', '{')
  expect(initialLocation().route).toEqual({ page: 'overview' })
})
it('reads each page a tab remembered with the parameters it takes, and leaves out what it does not know', () => {
  expect(parseRoute({ page: 'trigger', query: { filter: 'nope', trigger: 'e1' } })).toEqual({ page: 'trigger' })
  expect(parseRoute({ page: 'trigger', id: 'github:1', query: { trigger: 'e1', filter: 'recent' } }))
    .toEqual({ page: 'trigger', id: 'github:1', query: { trigger: 'e1' } })
  expect(parseRoute({ page: 'eval', query: { filter: 'stop', window: '7d' } })).toEqual({ page: 'eval', query: { filter: 'stop' } })
  expect(parseRoute({ page: 'execution', id: 5, query: { filter: 'idle' } })).toEqual({ page: 'execution', query: { filter: 'idle' } })
  expect(parseRoute({ page: 'settings', query: { group: 'policy', source: 'feishu' } }))
    .toEqual({ page: 'settings', query: { group: 'source', source: 'feishu' } })
  expect([parseRoute('overview'), parseRoute(null)]).toEqual([undefined, undefined])
})
it('opens the settings that fix each setup problem: the Deployment group, or the card of the Source it names', () => {
  expect(setupPage('deployment')).toEqual({ page: 'settings', query: { group: 'deployment' } })
  for (const place of ['github', 'feishu'] as const) expect(setupPage(place)).toEqual({ page: 'settings', query: { group: 'source', source: place } })
})
