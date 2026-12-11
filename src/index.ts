/** Library entry: the pieces `src/main.ts` wires together, for embedding and tests. The process entry is `main.ts`. */
export { Runtime, SESSION_ENV, type RuntimeOptions } from './app/runtime.ts'
export { ManagementServer, type ManagementServerOptions } from './app/server.ts'
export { ConfigSchema, configPath, loadConfig, parseConfig, watchConfig, type SuperagentConfig, type Volatile } from './config.ts'
export { machineOf, type Deployment, type DeploymentConfig, type Machine } from './deployment.ts'
export { CliBackend, type CliBackendOptions } from './backend/cli.ts'
export { SdkBackend, type SdkBackendOptions } from './backend/sdk.ts'
export type { BackendError, BackendEvent, ClaudeBackend, Delivery, Effort, ErrorClass, HostTool, Role, SessionHandle, SessionKey, SessionSpec, TaskInfo,
  ToolProfile, TranscriptEntry, TurnResult } from './backend/types.ts'
export { LocalSubprocess, type Subprocess } from './infra/subprocess.ts'
export { register as registerGithub } from './sources/github.ts'
export { register as registerFeishu } from './sources/feishu.ts'
export * from './core/index.ts'
