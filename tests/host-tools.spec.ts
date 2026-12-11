/** Every model-facing tool must survive the MCP layer: a schema that is not a zod object is dropped silently there. */
import { expect, it } from 'vitest'
import { z } from 'zod'
import { listTools, mcpToolName, parseArgs, toRawShape } from '../src/backend/host-tools.ts'
import type { HostTool } from '../src/backend/types.ts'
import { executorTools, type ExecutorToolsHost } from '../src/app/tools/executor.ts'
import { mainTools, type MainToolsHost } from '../src/app/tools/main.ts'
import type { Ticket } from '../src/core/index.ts'

// The builders only read the host when a tool runs, except the GitHub login quoted in one description.
const main = mainTools({} as MainToolsHost)
const executor = executorTools({ github: { deployment: { github: { login: 'bot' } } } } as unknown as ExecutorToolsHost, { id: 't1' } as Ticket)

for (const [role, tools, count] of [['main', main, 14], ['executor', executor, 6]] as [string, HostTool[], number][]) {
  it(`defines the ${count} ${role} tools with unique orchestrator_ names`, () => {
    expect(tools).toHaveLength(count)
    expect(new Set(tools.map(tool => tool.name)).size).toBe(count)
    for (const tool of tools) expect(tool.name).toMatch(/^orchestrator_[a-z_]+$/)
  })
  it(`converts every ${role} tool schema to a zod raw shape and a JSON schema`, () => {
    for (const tool of tools) {
      expect(tool.schema, tool.name).toBeInstanceOf(z.ZodObject)
      const shape = toRawShape(tool)
      expect(Object.keys(shape).length, tool.name).toBeGreaterThan(0)
      for (const field of Object.values(shape)) expect(field, tool.name).toBeInstanceOf(z.ZodType)
    }
    for (const entry of listTools(tools)) expect(entry.inputSchema.type, entry.name).toBe('object')
  })
}
it('keeps tool names unique across the two Sessions where they overlap only by design', () => {
  const shared = main.map(tool => tool.name).filter(name => executor.some(tool => tool.name === name))
  expect(shared).toEqual(['orchestrator_read'])
  expect(mcpToolName('orchestrator_read')).toBe('mcp__sa__orchestrator_read')
})
it('applies strictness and refinements that the raw shape drops, when a tool runs', async () => {
  const save = main.find(tool => tool.name === 'orchestrator_settings_save')!
  const signal = new AbortController().signal
  await expect(save.execute({ block: 'policy', revision: 0, value: {}, extra: 1 }, signal, 'orchestrator-x')).rejects.toThrow()
  await expect(save.execute({ block: 'source', revision: 0, value: {} }, signal, 'orchestrator-x')).rejects.toThrow('source names the Source')
  expect(parseArgs(save, { block: 'policy', revision: 0, value: {} }).ok).toBe(true)
})
