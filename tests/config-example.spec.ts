/** The shipped example configuration must satisfy the real schema, so documentation cannot drift from it. */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { parseConfig } from '../src/config.ts'

it('examples/config.example.json validates against the configuration schema', () => {
  const raw = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'examples', 'config.example.json'), 'utf8'))
  expect(parseConfig(raw)).toMatchObject({ port: 4317, backend: 'cli' })
})

it('rejects a secret-shaped key next to the example values', () => {
  expect(() => parseConfig({ apiKey: 'x' })).toThrow(/apiKey/)
})
