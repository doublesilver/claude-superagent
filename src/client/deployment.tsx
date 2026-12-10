/**
 * Deployment settings view of the panel Settings tab.
 * Edits the machine-level limits of `config.json` over `GET/PUT /orchestrator/api/deployment` when the host reports them writable.
 */
import { LIMITS } from '../limits.ts'
import { usePoll, type SetupView } from './api.ts'
import { InfoTip, Input } from './controls.tsx'
import { SaveBar, useDraft } from './draft.tsx'
import { usePanel } from './provider.tsx'
import { Field, Fields } from './settings-kit.tsx'
import { CheckSetupButton, Hint, Section, SetupMessage } from './widgets.tsx'

const MACHINE_LIMITS = ['promptMaxChars', 'admissionContextMaxPages', 'admissionContextTimeoutMs'] as const
type LimitKey = typeof MACHINE_LIMITS[number]
type Limits = Record<LimitKey, string>
/** Answer of `GET deployment`; `src/app/api.ts` types it `unknown`, so the shape the panel reads is declared here. */
interface DeploymentView { revision: number; writable: boolean; limits: Partial<Record<LimitKey, number>> }
/** Body of `PUT deployment`: `null` removes a limit so the default applies again; `revision` guards against concurrent saves. */
interface DeploymentSave { revision: number; limits: Partial<Record<LimitKey, number | null>> }

const text = (value: unknown): string => typeof value === 'string' || typeof value === 'number' ? String(value) : ''
const limitsOf = (values: object | undefined): Limits =>
  Object.fromEntries(MACHINE_LIMITS.map(key => [key, text((values as Record<string, unknown> | undefined)?.[key])])) as Limits

/** Deployment configuration form; read-only while the host does not serve writable values. */
export function DeploymentPage({ setup }: { setup: SetupView }) {
  const { t, notify, call } = usePanel()
  const { data, error, reload } = usePoll(async () => await call('GET deployment') as DeploymentView, [call])
  const editable = !!data?.writable && !error
  // Pass `revision` only while the host serves writable values so a draft started before then rebases once writable.
  const draft = useDraft({ saved: limitsOf(editable ? data.limits : setup.machine), revision: editable ? data.revision : undefined,
    reload: async () => { await reload() },
    save: async (value, revision, base) => {
      const changed = MACHINE_LIMITS.filter(key => value[key].trim() !== base[key].trim())
      const body: DeploymentSave = { revision, limits: Object.fromEntries(changed.map(key => [key, value[key].trim() ? Number(value[key]) : null])) }
      const { saved } = await call('PUT deployment', { body })
      if (!saved) throw new Error(t('deploymentRefused'))
      await reload()
      notify(t('saved'))
      return { revision: revision + 1, restarting: false }
    } })
  const readOnlyHint = error ? t('deploymentUnavailable') : !data ? t('loading') : !editable ? t('deploymentReadOnly') : undefined
  const limit = (key: LimitKey, label: string) => <Field label={label}>
    <Input type="number" min={LIMITS[key].min} max={LIMITS[key].max} step={1} value={draft.value[key]} disabled={!editable}
      onChange={event => draft.edit({ ...draft.value, [key]: event.target.value })} />
  </Field>
  return <form className="dt-form" onSubmit={event => { void draft.submit(event) }}>
    <Fields disabled={draft.busy}>
      <Hint>{t('deploymentIntro')}</Hint>
      {setup.problem && <div className="dt-row-buttons">
        <p className="dt-error" role="status"><SetupMessage problem={setup.problem} lead /></p><CheckSetupButton />
      </div>}
      <Section title={t('deploymentMachine')}>
        {readOnlyHint && <Hint>{readOnlyHint}</Hint>}
        <div className="dt-field">
          <span className="dt-field-head">{t('deploymentStateDir')}<InfoTip text={t('deploymentStateDirHint')} /></span>
          <span className="dt-mono">{setup.machine.stateDir}</span>
        </div>
      </Section>
      <Section title={t('deploymentLimits')} hint={t('deploymentLimitsHint')}>
        {limit('promptMaxChars', t('deploymentPromptMaxChars'))}
        {limit('admissionContextMaxPages', t('deploymentContextPages'))}
        {limit('admissionContextTimeoutMs', t('deploymentContextTimeout'))}
      </Section>
    </Fields>
    {editable && <SaveBar {...draft} onDiscard={draft.discard} />}
  </form>
}
