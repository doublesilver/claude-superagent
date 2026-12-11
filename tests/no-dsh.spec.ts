import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { expect, it } from 'vitest'

const ROOT = process.cwd()
const SELF = 'tests/no-dsh.spec.ts'
/** What the Claude port must not mention again: the earlier host's packages, its environment prefix, and its skill prefix. */
const FORBIDDEN = [/@deepseek-ai/, /DSH_SUPERAGENT/, /dsh-superagent/]

function files(path: string): string[] {
  if (!statSync(path).isDirectory()) return [path]
  return readdirSync(path).flatMap(name => name === 'node_modules' ? [] : files(join(path, name)))
}

it('keeps every earlier-host name out of the source, tests, prompts, skills, scripts, examples and package.json', () => {
  const found = ['src', 'tests', 'prompts', 'skills', 'scripts', 'examples', 'package.json'].flatMap(entry => files(join(ROOT, entry)))
    .map(file => relative(ROOT, file)).filter(file => file !== SELF)
    .flatMap(file => {
      const text = readFileSync(join(ROOT, file), 'utf8')
      return FORBIDDEN.filter(pattern => pattern.test(text)).map(pattern => `${file}: ${pattern.source}`)
    })
  expect(found).toEqual([])
})

it('catches each forbidden name, so an empty result above is not a blind scan', () => {
  const samples = ['@deepseek-ai/cordis', 'DSH_' + 'SUPERAGENT_DIR', 'dsh-' + 'superagent-github']
  expect(samples.map(sample => FORBIDDEN.some(pattern => pattern.test(sample)))).toEqual([true, true, true])
})
