/** Panel language choice (`?lang=` first, then the stored choice, then the browser's) and the translator built from a dictionary. */
import { en, ko, zh } from './locales.ts'
import type { T } from './text.ts'

export const LANGS = ['zh', 'en', 'ko'] as const
export type Lang = typeof LANGS[number]
export const DICTIONARIES: Record<Lang, Record<string, string>> = { zh, en, ko }
const STORE = 'superagent/lang'

const asLang = (value: unknown): Lang | undefined => LANGS.find(lang => lang === value)
const fromTag = (tag: string): Lang => asLang(tag.slice(0, 2).toLowerCase()) ?? 'en'

/** Language to show: `?lang=` (remembered for later visits), else the remembered one, else the browser language, else English. */
export function detectLang(search = location.search, tag = navigator.language): Lang {
  const asked = asLang(new URLSearchParams(search).get('lang'))
  try {
    if (asked) { localStorage.setItem(STORE, asked); return asked }
    return asLang(localStorage.getItem(STORE)) ?? fromTag(tag)
  } catch (error) {
    // Storage may be blocked; the choice then lasts only for this visit.
    void error
    return asked ?? fromTag(tag)
  }
}

/** Translator over `dictionary`; a missing key reads as the key, and `{name}` placeholders take `values`. */
export const translator = (dictionary: Record<string, string>): T => ((key, values) => {
  const template = dictionary[key] ?? key
  return values ? template.replace(/\{(\w+)\}/g, (match, name: string) => name in values ? String(values[name]) : match) : template
}) as T
