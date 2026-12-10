// Prints, as one JSON object, what a worker session of this repository gets: the `--settings` content from `isolationSettings` and
// the environment the CLI backend builds (src/app/runtime.ts sessionEnv, src/backend/cli.ts start). Run it with the node that runs
// the service (it imports src/backend/profiles.ts directly, which needs node's built-in type stripping, node 22.18 or later).
//
// Usage: node scripts/sandbox-probe/settings.mjs <stateDir> <cwd> <sessionKey> <claudeConfigDir> <protectedPath>...
// Output: {"settings": {...}, "env": {...}, "cacheDir": "...", "tmpDir": "..."}
import { join } from 'node:path'
import { WORKER_PROFILE, cacheEnv, isolationSettings, profileEnv, sessionCacheDir, sessionTmpDir } from '../../src/backend/profiles.ts'

const [stateDir, cwd, key, claudeConfigDir, ...protectedPaths] = process.argv.slice(2)
if (!stateDir || !cwd || !key || !claudeConfigDir) {
  console.error('usage: settings.mjs <stateDir> <cwd> <sessionKey> <claudeConfigDir> <protectedPath>...')
  process.exit(2)
}
const cacheDir = sessionCacheDir(key), tmpDir = sessionTmpDir(key, stateDir)
const settings = isolationSettings({ cwd, stateDir, claudeConfigDir, denyRead: [join(stateDir, 'run')], denyWrite: protectedPaths, role: 'worker', cacheDir })
// The git variables mirror agentVariables() (src/infra/environment.ts), which this script cannot import: that module's imports use
// TypeScript syntax node does not strip. tests/environment.spec.ts keeps the two in step.
const git = { GIT_CONFIG_GLOBAL: join(stateDir, 'worker-gitconfig'), GIT_CONFIG_NOSYSTEM: '1', GIT_ASKPASS: '', GIT_TERMINAL_PROMPT: '0',
  GIT_NO_REPLACE_OBJECTS: '1', GIT_GRAFT_FILE: '/dev/null/grafts' }
const env = { ...git, ...profileEnv(WORKER_PROFILE), ...cacheEnv(cacheDir), CLAUDE_CODE_TMPDIR: tmpDir }
process.stdout.write(JSON.stringify({ settings, env, cacheDir, tmpDir }))
