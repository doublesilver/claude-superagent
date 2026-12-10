/** Compatibility shim: the Executor moved to `claude.ts`; existing imports of this module keep working. */
export * from './claude.ts'
export { ClaudeExecutor as DshExecutor } from './claude.ts'
