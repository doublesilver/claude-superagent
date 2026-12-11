#!/usr/bin/env node
// A stand-in for `claude -p --input-format stream-json --output-format stream-json`: it answers `initialize`, then replays frames shaped
// like the recordings in tests/fixtures/claude-recordings (taken from the W0 spike) for scripted turns, and honours the control
// requests `interrupt` and `stop_task`, SIGINT and SIGTERM.
//
// The script is found beside the `--settings` file the backend wrote: `<run>/<key>.settings.json` -> `<run>/<key>.script.json`, a JSON
// array of turns (one is taken per turn): { gate?: file name, text?, retries?, tasks?, exit?: { code }, apiKeySource?, rateLimit?,
// assistantError?, subtype?, isError? }. A gate holds the turn until `<run>/<key>.gate.<name>` exists or the turn is interrupted; a
// task with `afterTurn` outlives the turn until `<run>/<key>.finish.<id>` exists; with FAKE_STOP_ANSWER_FIRST=1 in its environment, a `stop_task`
// is answered before the task's end is announced. Every start also records `<run>/<key>.invocation.json`, and every frame
// in and out goes to `<run>/<key>.trace.log`.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { randomUUID } from 'node:crypto'

const argv = process.argv.slice(2)
const flag = name => { const at = argv.indexOf(name); return at >= 0 ? argv[at + 1] : undefined }
const sessionId = flag('--session-id') ?? flag('--resume') ?? randomUUID()
const settings = flag('--settings')
const runDir = settings ? dirname(settings) : process.cwd()
const key = settings ? basename(settings, '.settings.json') : 'fake'
const path = suffix => join(runDir, `${key}.${suffix}`)
writeFileSync(path('invocation.json'), JSON.stringify({ argv, env: process.env, cwd: process.cwd() }))

const recorded = readFileSync(new URL('./claude-recordings/input-fields.jsonl', import.meta.url), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
const template = pick => structuredClone(recorded.find(pick))
const templates = {
  init: template(frame => frame.subtype === 'init'),
  assistant: template(frame => frame.type === 'assistant' && frame.message.content.some(block => block.type === 'text')),
  result: template(frame => frame.type === 'result' && frame.num_turns === 1),
  rateLimit: template(frame => frame.type === 'rate_limit_event'),
  taskStarted: template(frame => frame.subtype === 'task_started'),
  taskNotification: template(frame => frame.subtype === 'task_notification'),
  lifecycle: template(frame => frame.type === 'command_lifecycle'),
}
const trace = (direction, text) => appendFileSync(path('trace.log'), `${Date.now()} ${direction} ${text}\n`)
const out = frame => {
  const line = JSON.stringify({ session_id: sessionId, uuid: randomUUID(), ...frame })
  trace('out', line)
  process.stdout.write(`${line}\n`)
}
const lifecycle = (uuid, state) => out({ ...templates.lifecycle, command_uuid: uuid, state })
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const takeScript = () => {
  const file = path('script.json')
  const turns = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : []
  const turn = turns.shift() ?? {}
  writeFileSync(file, JSON.stringify(turns))
  return turn
}

let turn // { consumed: string[], interrupted: boolean } while a turn runs
let held = [] // `priority: later` messages waiting for the next turn
const tasks = new Map() // task id -> { afterTurn }
const seen = new Set() // client uuids taken so far

function endTask(id, status) {
  if (!tasks.delete(id)) return false
  out({ ...templates.taskNotification, task_id: id, status, summary: id })
  return true
}
async function runTurn(messages) {
  turn = { consumed: [], interrupted: false }
  const script = takeScript()
  for (const message of messages) { lifecycle(message.uuid, 'queued'); lifecycle(message.uuid, 'started'); turn.consumed.push(message.uuid) }
  if (script.exit) process.exit(script.exit.code ?? 1)
  out({ ...templates.init, apiKeySource: script.apiKeySource ?? 'none', user_message_uuids: [...turn.consumed] })
  ;(script.retries ?? []).forEach((retry, index) => out({ type: 'system', subtype: 'api_retry', attempt: index + 1, max_retries: script.retries.length,
    retry_delay_ms: 10, error_status: retry.status ?? null, error: retry.error }))
  out({ ...templates.rateLimit, rate_limit_info: { ...templates.rateLimit.rate_limit_info, status: script.rateLimit ?? 'allowed' } })
  for (const task of script.tasks ?? []) {
    tasks.set(task.id, { afterTurn: task.afterTurn === true })
    out({ ...templates.taskStarted, task_id: task.id, description: task.description ?? task.id })
  }
  // A little model latency, so messages already written to stdin are read before the turn ends (they fold into it, as in the CLI).
  await sleep(5)
  while (script.gate && !turn.interrupted && !existsSync(path(`gate.${script.gate}`))) await sleep(5)
  const interrupted = turn.interrupted
  if (script.text && !interrupted) {
    const assistant = structuredClone(templates.assistant)
    assistant.message.content = [{ type: 'text', text: script.text }]
    out({ ...assistant, ...script.assistantError ? { error: script.assistantError } : {} })
  }
  for (const [id, task] of [...tasks]) if (!task.afterTurn) endTask(id, interrupted ? 'stopped' : 'completed')
  const failed = interrupted || script.isError === true
  const result = { ...templates.result, subtype: interrupted ? 'error_during_execution' : script.subtype ?? 'success', is_error: failed, result: interrupted ? '' : script.text ?? '',
    num_turns: 1, total_cost_usd: 0.001, user_message_uuids: [...turn.consumed], permission_denials: [], ...failed ? { errors: ['stopped'] } : {} }
  out(result)
  for (const uuid of turn.consumed) lifecycle(uuid, interrupted ? 'cancelled' : 'completed')
  turn = undefined
  if (held.length) { const next = held; held = []; await runTurn(next) }
}
function onUser(frame) {
  const message = { uuid: frame.uuid ?? randomUUID(), later: frame.priority === 'later' }
  // Like the CLI, drop a message whose uuid is already in the transcript: it completes without a turn.
  if (seen.has(message.uuid)) return lifecycle(message.uuid, 'completed')
  seen.add(message.uuid)
  if (frame.shouldQuery === false) {
    lifecycle(message.uuid, 'queued'); lifecycle(message.uuid, 'started')
    out({ ...templates.init, user_message_uuids: [message.uuid] })
    lifecycle(message.uuid, 'completed')
    return out({ ...templates.result, num_turns: 0, result: '', user_message_uuids: [message.uuid] })
  }
  if (!turn) return void runTurn([message])
  if (message.later) return void held.push(message)
  lifecycle(message.uuid, 'queued'); lifecycle(message.uuid, 'started')
  turn.consumed.push(message.uuid)
}
function onControl(frame) {
  const { request_id: requestId, request } = frame
  const respond = (response, error) => out({ type: 'control_response', response: error
    ? { subtype: 'error', request_id: requestId, error } : { subtype: 'success', request_id: requestId, response } })
  switch (request.subtype) {
    case 'initialize': return respond({ claude_code_version: 'fake', pid: process.pid, models: [{ value: 'opus', displayName: 'Opus' }, { value: 'sonnet', displayName: 'Sonnet' }] })
    case 'interrupt':
      if (turn) turn.interrupted = true
      return respond({ still_queued: held.map(message => message.uuid) })
    case 'stop_task':
      if (!tasks.has(request.task_id)) return respond(undefined, `no task ${request.task_id}`)
      // W0 saw the end announced before the answer; FAKE_STOP_ANSWER_FIRST=1 answers first, an order the backend must also take.
      if (process.env.FAKE_STOP_ANSWER_FIRST === '1') { respond({}); return void setTimeout(() => { endTask(request.task_id, 'stopped') }, 10) }
      endTask(request.task_id, 'stopped')
      return respond({})
    default: return respond(undefined, `unsupported ${request.subtype}`)
  }
}
setInterval(() => {
  for (const [id, task] of tasks) if (task.afterTurn && existsSync(path(`finish.${id}`))) endTask(id, 'completed')
}, 10)
process.on('SIGINT', () => process.exit(0))
process.on('SIGTERM', () => process.exit(143))
createInterface({ input: process.stdin }).on('line', line => {
  trace('in', line)
  let frame
  try { frame = JSON.parse(line) } catch { return }
  if (frame.type === 'user') onUser(frame)
  else if (frame.type === 'control_request') onControl(frame)
}).on('close', () => { if (!turn && !tasks.size) process.exit(0) })
