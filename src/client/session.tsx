/** Session transcript page: the entries of one Session as read from its Claude session file, and a copy of its `claude --resume` command. */
import { resumeCommand, resumeUuid } from '../navigation.ts'
import { usePoll } from './api.ts'
import { Button, Icon } from './controls.tsx'
import { usePanel } from './provider.tsx'
import { errorText, type T } from './text.ts'
import { Hint, LoadState, PageHead } from './widgets.tsx'

interface Line { who: 'user' | 'assistant' | 'tool'; text: string }
const CLIP = 2000
const clip = (text: string) => text.length > CLIP ? `${text.slice(0, CLIP)}…` : text
const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' ? value as Record<string, unknown> : {}

/** One readable line of a transcript entry (a Claude session message); entries without text, such as summaries, yield none. */
function lineOf(entry: unknown): Line | undefined {
  const { type, role: topRole, message, content: topContent } = record(entry)
  const inner = record(message)
  const role = inner.role ?? topRole ?? type
  const content = inner.content ?? topContent
  if (role !== 'user' && role !== 'assistant') return undefined
  const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content.map(record) : []
  const parts = blocks.flatMap(block => {
    if (block.type === 'text' && typeof block.text === 'string') return [block.text]
    if (block.type === 'tool_use') return [`${String(block.name)}(${JSON.stringify(block.input ?? {})})`]
    if (block.type === 'tool_result') return [typeof block.content === 'string' ? block.content : JSON.stringify(block.content ?? '')]
    return []
  })
  const text = parts.join('\n').trim()
  if (!text) return undefined
  const tool = blocks.some(block => block.type === 'tool_use' || block.type === 'tool_result')
  return { who: tool ? 'tool' : role, text: clip(text) }
}
const whoLabel = (t: T, who: Line['who']) => t(who === 'user' ? 'sessionUser' : who === 'assistant' ? 'sessionAssistant' : 'sessionTool')

/** Transcript route page; polls so a running Session's new entries appear. */
export function SessionPage({ id }: { id: string }) {
  const { t, call, notify } = usePanel()
  const { data, error } = usePoll(() => call('GET sessions/:key/transcript', { key: id }), [call, id])
  const uuid = data && resumeUuid(id, data.entries)
  const copy = () => {
    if (!uuid) { notify(t('sessionNoResume')); return }
    const command = resumeCommand(uuid)
    navigator.clipboard.writeText(command).then(() => { notify(t('sessionResumeCopied', { command })) }, failure => { notify(errorText(failure)) })
  }
  const lines = (data?.entries ?? []).flatMap(entry => lineOf(entry) ?? [])
  return <>
    <PageHead title={t('sessionTitle')}>
      <Button variant="outline" size="sm" icon={<Icon name="copy" size={14} />} disabled={!data} onClick={copy}>{t('sessionResume')}</Button>
    </PageHead>
    <LoadState error={error} loading={!data} />
    {data && !lines.length && <Hint>{t('sessionEmpty')}</Hint>}
    {lines.length > 0 && <ul className="dt-list">{lines.map((line, index) => <li key={index} className="dt-row"><div className="dt-row-main">
      <div className="dt-row-meta"><span>{whoLabel(t, line.who)}</span></div>
      <pre className="dt-pre">{line.text}</pre>
    </div></li>)}</ul>}
  </>
}
