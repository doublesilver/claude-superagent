/** Public surface of the panel bundle: the root component, the dictionaries, and the language helpers. */
export { App, type AppProps } from './app.tsx'
export { DICTIONARIES, LANGS, detectLang, translator, type Lang } from './i18n.ts'
export { en, ko, zh, type DshSuperagentKey } from './locales.ts'
export type { T } from './text.ts'
