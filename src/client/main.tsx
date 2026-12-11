/** Browser entry point: mounts the panel into `#root` in the detected language. */
import { createRoot } from 'react-dom/client'
import { App, DICTIONARIES, detectLang, translator } from './index.tsx'

const lang = detectLang()
document.documentElement.lang = lang
const root = document.getElementById('root')
if (!root) throw new Error('The panel page has no #root element')
createRoot(root).render(<App t={translator(DICTIONARIES[lang])} />)
