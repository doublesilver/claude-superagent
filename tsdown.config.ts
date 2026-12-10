import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { defineConfig } from 'tsdown'
// `?raw` imports a file as its text, as Vite and vitest do; tsdown refuses `.css` ids without @tsdown/css, so this loads them.
const raw = { name: 'raw',
  resolveId: (source: string, importer?: string) => source.endsWith('?raw') && importer ? resolve(dirname(importer), source) : undefined,
  load: (id: string) => id.endsWith('?raw') ? { code: `export default ${JSON.stringify(readFileSync(id.slice(0, -4), 'utf8'))}`, moduleType: 'js' as const }
    : undefined }
export default defineConfig([
  { entry: { index: 'src/index.ts', main: 'src/main.ts', 'github-watch': 'src/sources/github.ts', 'feishu-watch': 'src/sources/feishu.ts', 'hook-bash': 'src/backend/hook-bash.ts' }, outDir: 'lib', format: 'esm', fixedExtension: false, platform: 'node', target: 'es2024', dts: true, clean: ['lib/*.js', 'lib/*.d.ts'], deps: { neverBundle: [/^@deepseek-ai\//, 'zod', 'proper-lockfile'] } },
  // `lib/` is cleaned by glob so it does not remove `lib/panel/`, which builds in parallel. The panel is a standalone page: React is bundled in, and `panel/` (index.html, theme.css) is copied beside the script.
  { entry: { main: 'src/client/main.tsx' }, outDir: 'lib/panel', format: 'esm', platform: 'browser', target: 'es2022', dts: false, clean: true,
    plugins: [raw], define: { 'process.env.NODE_ENV': '"production"' }, copy: [{ from: 'panel/*', to: 'lib/panel' }] },
])
