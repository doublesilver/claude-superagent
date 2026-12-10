/** Helpers that expose a `HostTool` to MCP: the zod raw shape (SDK), the JSON schema (HTTP MCP), and the model-visible name. */
import { z } from 'zod'
import type { HostTool } from './types.ts'

/** MCP server name under which host tools appear to the model. */
export const MCP_SERVER = 'sa'
/** The name the model sees, e.g. `mcp__sa__orchestrator_report`. */
export const mcpToolName = (name: string): string => `mcp__${MCP_SERVER}__${name}`
/** Raw shape for `tool(name, description, shape, handler)` of the Agent SDK. */
export const toRawShape = (tool: HostTool): z.ZodRawShape => tool.schema.shape
/** JSON schema of the tool's input, for an HTTP MCP `tools/list` answer. */
export const toJsonSchema = (tool: HostTool): Record<string, unknown> => z.toJSONSchema(tool.schema) as Record<string, unknown>
/** MCP `tools/list` entries for a set of tools. */
export const listTools = (tools: readonly HostTool[]): { name: string; description: string; inputSchema: Record<string, unknown> }[] =>
  tools.map(tool => ({ name: tool.name, description: tool.description, inputSchema: toJsonSchema(tool) }))
/** Validates call arguments, returning a message for the model instead of throwing when they do not match. */
export function parseArgs(tool: HostTool, args: unknown): { ok: true; value: unknown } | { ok: false; error: string } {
  const parsed = tool.schema.safeParse(args ?? {})
  return parsed.success ? { ok: true, value: parsed.data } : { ok: false, error: z.prettifyError(parsed.error) }
}
