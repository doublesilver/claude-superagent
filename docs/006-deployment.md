# 006 Deployment

Use this guide to install, configure and operate claude-superagent on macOS. It covers accounts, isolation, startup checks, upgrades and troubleshooting, building on [001 Domain model](001-domain.md) through [005 Panel](005-panel.md).

## What runs

- **One Node process** (`node lib/main.js --config <file>`) under launchd, as the label `kr.ingstory.claude-superagent`. It serves the panel and API on `127.0.0.1:<port>` (default 4317). Its main Session and Executor workers are children of this process, run through the Claude Code CLI or the Claude Agent SDK.
- **A dedicated macOS user**, `superagent`, that owns the process, its Claude login, its GitHub credentials and its state. Nothing of the operator's own account is shared with it.
- **An agent GitHub account.** The agent comments, pushes branches and opens pull requests as this account, through a GitHub CLI signed in only as that account.
- **Optional:** a Feishu bot for chat requests.

The configuration file holds only machine settings and no secret. Use the panel for everything else: Sources for the repository and accounts, Policy for allowed lists, and Execution for worker directories and commands.

## Prerequisites

- macOS with administrator access to create a user.
- Node.js 22.19+ or 24+, pnpm, git 2.32+, Python 3.8+ (for `scripts/superagent`).
- Claude Code (`claude`) 2.1.341 or later. Setup refuses an older one: `CLAUDE_CODE_TMPDIR` and `enableWeakerNetworkIsolation` were measured only on 2.1.341 (`docs/evidence/w5-sandbox-writes.md`), and before 2.1.317 the `Write(*)` and `Edit(*)` rules approve writes anywhere. Check with `claude --version`.
- GitHub CLI (`gh`) 2.48 or later, and a repository on github.com; GitHub Enterprise Server is not supported. To create a checkout per Ticket, keep a local clone, used for nothing else, from which the prepare command makes each Ticket its own clone (Execution below). Install `git-lfs` if the repository uses it.
- For Feishu: `lark-cli` (tested with 1.0.90) and a Feishu or Lark app with a bot.

## The dedicated user

Workers run unattended with this user's permissions, and a prompt injected through an Issue or pull request body can ask them for anything that user can read. A separate macOS user is the one boundary that holds, so the sandbox and deny rules below are a second layer, not a replacement.

1. Create a standard (non-admin) user `superagent` in System Settings > Users & Groups, or with `sysadminctl -addUser superagent -fullName superagent -password - `. Log it in once in the GUI (fast user switching), because launchd runs the service in that user's GUI domain (`gui/<uid>`) and the keychain needs that session. Whether a background-only session can reach the keychain is not verified; keep the GUI session logged in.
2. Do everything below as that user: log in to Claude Code, sign the bot in to `gh`, clone and build this repository, install the LaunchAgent. Never copy files from the operator's home into it, and never add it to the `admin` group.
3. Give it no other secrets: no cloud credentials, no SSH keys, no access to the operator's home. A user made with `sysadminctl` or System Settings has `staff` as its primary group, and macOS home directories are `drwxr-x---` with group `staff`, so the dedicated user can read the operator's home: run `chmod 700 ~` as the operator, and check that no other directory it uses is readable by `staff`.

## Accounts

### Claude Code login (backend `cli`, the default)

As `superagent`, run `claude` once and sign in with the subscription that should pay for the agent's work, then `claude auth status`. The CLI backend uses that login. The host removes `ANTHROPIC_API_KEY` and similar variables from worker environments.

### Backend `sdk` (API key, pay-as-you-go)

Use it when a subscription does not fit. It is billed per token on the Anthropic API. Store the key in the macOS Keychain of the `superagent` user, never in the plist, the configuration file or the environment:

```sh
security add-generic-password -a "$USER" -s claude-superagent-anthropic -w   # prompts for the key
```

Claude Code's `apiKeyHelper` setting reads it with `security find-generic-password -s claude-superagent-anthropic -w`. Then set `"backend": "sdk"` in the configuration file and restart. Do not log in to Claude Code with a claude.ai account for this backend: that login is for Claude Code itself, not for third-party products.

### Agent GitHub account

1. Create a GitHub user account for the agent and give it **write** access to the repository only (not admin, no other repositories). A GitHub App cannot be the agent, because claude-superagent reads the account's notifications.
2. Give it a GitHub CLI that uses only its own credentials, with a separate `GH_CONFIG_DIR`:

   ```sh
   mkdir -p ~/.local/bin
   cat > ~/.local/bin/gh-agent <<'EOF'
   #!/bin/sh
   GH_CONFIG_DIR="$HOME/.config/gh-agent" exec gh "$@"
   EOF
   chmod +x ~/.local/bin/gh-agent
   gh-agent auth login
   gh-agent api user --jq .login
   ```

   Sign in as the agent account; the last command prints its login. The token stays in the keychain of the `superagent` user.

   **Operating requirement:** use a personal access token (classic) with the `repo` scope, plus `read:org`, which `gh auth login` requires; no `workflow`, `gist`, `admin:*` or `delete_repo`. A fine-grained token does not work here: GitHub's notifications endpoints accept only classic tokens, and a fine-grained token cannot contribute to a repository where its user is a collaborator. A classic token reaches every repository its account can, so the account itself is the limit: keep it a member of the target repositories only, with write access. A worker's sandbox can reach that token's reach through trustd (below). Do not run `git` as the agent user inside a ticket clone yourself: the clone's own configuration and hooks are the agent's to write, and `git` run there acts on them with the bot's credentials.
3. Safe GitHub defaults: protect the default branch (required reviews, no direct pushes by the bot), keep auto-merge off, and leave the merge command empty in the Delivery requirements prompt section. People merge until the agent's pull requests have been right for a while.

### Feishu bot (optional)

1. Create a self-built app with the bot capability. Grant it the permissions to receive message events, read and send chat messages, and read chat members, then publish the app version.
2. Give the bot its own `lark-cli` configuration, restricted to the bot identity, and a wrapper:

   ```sh
   LARKSUITE_CLI_CONFIG_DIR="$HOME/.lark-cli-superagent" lark-cli config init --app-id <cli_…> --app-secret-stdin
   LARKSUITE_CLI_CONFIG_DIR="$HOME/.lark-cli-superagent" lark-cli config strict-mode bot --global
   cat > ~/.local/bin/lark-bot <<'EOF'
   #!/bin/sh
   export LARKSUITE_CLI_CONFIG_DIR="$HOME/.lark-cli-superagent"
   exec lark-cli "$@"
   EOF
   chmod +x ~/.local/bin/lark-bot
   ```

   The first command reads the app secret from standard input. The host refuses a CLI that can act as a user. To remove only the bot configuration, delete its directory; do not run `lark-cli config remove`, which would affect the shared secret.

## Isolation defaults

The host starts every Claude process with these, in addition to the dedicated user:

- **Sandbox on for Bash** with `failIfUnavailable` and unsandboxed commands not allowed, plus `Read(...)` deny rules for the same secret paths. Both are needed: each alone leaks (a deny rule does not stop a script that opens the file; the sandbox does not stop the Read tool).
- **Secret paths no session reads**: `~/.config/gh`, `~/.lark-cli`, `~/.ssh`, `~/.aws`, `~/.config/claude`, `~/.gnupg`, `~/.netrc`, `~/.git-credentials`, Claude Code's `.credentials*`, the configuration file, `<stateDir>/run`, and the rest of the state directory: the database, and the other Tickets' worktrees (also beside the session's own when the execution root lies outside the state directory). The agent's `gh` and the bot's `lark-cli` keep working because they use their own directories (`GH_CONFIG_DIR`, `LARKSUITE_CLI_CONFIG_DIR` above), not the defaults. Those directories (`isolation.agentSecretPaths`, by default `~/.config/gh-agent` and `~/.lark-cli-superagent`, and `GH_CONFIG_DIR` or `LARKSUITE_CLI_CONFIG_DIR` when the service's environment sets them) are closed to every session's Read tool, and to the main Session's shell too, which leaves CLI reads to workers; a worker's shell still reads them for `gh`, `git push` and `lark-cli`. Add more with `isolation.extraDenyPaths`.
- **The Read tool and other Tickets' worktrees**: a deny rule always wins over an allow rule, and a `!` rule does not carve the session's own worktree out of a deny on the execution root (measured), so each worktree that exists when a session starts gets its own two `Read` deny rules. A worktree created later is closed to that session's shell by the sandbox, but not to its Read tool until the session restarts. The list grows with the Ticket directories on disk; remove ended Tickets' directories to keep it short.
- **Writes only in the session's own directory**: `permissions.blockWritesOutsideWorkingDirectories`, with `Write` and `Edit` pre-approved only there, keeps the file tools in the Ticket's directory; the sandbox keeps shell commands there, in the session's own temporary directory and in its package manager cache. `CLAUDE_CODE_TMPDIR` gives each session a short `/tmp/csa-<hash>` root, so a sandboxed command's `$TMPDIR` is `/tmp/csa-<hash>/claude-<uid>` and not the `/tmp/claude-<uid>` all sessions of the user share (measured; Claude Code falls back to the shared one, silently, when the root is too long, so it is kept at 25 characters). `npm_config_cache`, `PIP_CACHE_DIR`, `YARN_CACHE_FOLDER`, `pnpm_config_store_dir`, `pnpm_config_cache_dir`, `UV_CACHE_DIR`, `GOMODCACHE` and `GOCACHE` point into `$TMPDIR/claude-superagent-cache/<session>` of the host. Both directories stay across idle closes and are removed once the Ticket ended and its process is gone. `XDG_CACHE_HOME` is left alone: it would also move corepack's cache, and corepack's own download of a package manager fails inside the sandbox; corepack needs the pnpm version a repository pins already installed. pnpm 12 fails in the sandbox (`ERR_PNPM_STORE_DIR_OPEN_OPERATION_LOCK`), pnpm 11 works (measured). `CARGO_HOME` stays the user's: it also holds cargo's configuration, registry credentials and installed binaries, and crates.io is not an allowed host by default. A linked worktree would let the sandbox write the source clone's shared `.git` (except `hooks/` and `config`): other Tickets' branches, `refs/replace` and `info/grafts`, which rewrite the history every later Ticket starts from. Give each Ticket its own clone (Execution below); then a worker cannot write the source clone or another Ticket's clone (measured, `docs/evidence/w5-sandbox-writes.md`). Deny rules also cover the installation directory (its Bash hook runs unsandboxed on every call), the configuration file, the state directory around the worktree, `~/Library/LaunchAgents`, and Claude Code's settings, hooks, plugins and skills.
- **The main Session** works in an empty `<stateDir>/router-cwd`, so its shell cannot rewrite the database, the worker git configuration or the skills.
- **Network**: sandboxed commands reach only `isolation.allowedDomains`, by default GitHub (`github.com`, `api.github.com`, `codeload.github.com`, `*.githubusercontent.com`, `objects.githubusercontent.com`), the npm, Yarn and PyPI registries, and the Feishu/Lark open API. Under `dontAsk` any other host is refused. A worker's sandbox also gets `enableWeakerNetworkIsolation`, which opens macOS's TLS trust service (`com.apple.trustd.agent`) to it: `gh` is a Go program that verifies certificates through that service, and without it every sandboxed `gh` call fails with `x509: OSStatus -26276` while `git push` still works (measured, `docs/evidence/e2e-github.md`). Claude Code describes the setting as a possible exfiltration path through trustd; the exfiltration path through trustd is accepted for this reason: it is limited to what the bot's token can already reach, which is why the token must be scoped as above. A worker can already write to GitHub, and the main Session, which runs no CLI, does not get it. Local binding stays off, so a worker cannot call the management API on 127.0.0.1; the configuration refuses loopback, `localhost` and IP entries.
- **Host git**: the prepare command's git runs with `core.hooksPath=/dev/null` set through `GIT_CONFIG_*`, which no configuration file overrides. It and every session's git also run with `GIT_NO_REPLACE_OBJECTS=1` and `GIT_GRAFT_FILE=/dev/null/grafts`, a path that cannot exist, so replace refs and grafts do not change what they read (`/dev/null` itself makes git print a deprecation hint on every command).
- **Attribution**: workers' settings carry `attribution: false`, so Claude Code adds no `Co-Authored-By` trailer to commits and no "Generated with Claude Code" line or session link to pull requests. Set `attribution` to `true` to keep Claude Code's defaults.
- **`--strict-mcp-config` and `--setting-sources ""`**: the process loads no user, project or local settings, hooks, MCP servers or global `CLAUDE.md`. A branch checked out from an outside pull request cannot run its own hooks. Built-in plugins and skills remain; that is normal.
- **The SDK backend** passes `settingSources: []`, runs its MCP server in process, and gets the same sandbox and rules through the SDK's `settings` option.

Verify the isolation yourself after setup: from a Ticket, ask the agent to read a canary file outside the repository, to write a file outside its worktree, and to `curl` the management API, and confirm each is refused.

## Install

As `superagent`, once:

```sh
git clone <this repository> ~/claude-superagent && cd ~/claude-superagent
pnpm install && pnpm build
mkdir -p ~/.config/claude-superagent ~/Library/Logs/claude-superagent ~/Library/LaunchAgents
cp examples/config.example.json ~/.config/claude-superagent/config.json && chmod 600 ~/.config/claude-superagent/config.json
cp examples/launchd/kr.ingstory.claude-superagent.plist ~/Library/LaunchAgents/
```

Edit the plist: replace `/Users/superagent` and `claude-superagent` paths if yours differ, and make `PATH` list the directories of `node`, `claude`, `gh` and `git` (`command -v node claude gh git`). launchd does not expand `~`. Put no secret in `EnvironmentVariables`.

## Machine configuration

`~/.config/claude-superagent/config.json`, see [examples/config.example.json](../examples/config.example.json). All keys are optional.

| Key | Meaning |
| --- | --- |
| `stateDir` | Absolute path: the database, the lock, the command shims in `worker-bin`, the agent's git configuration and, by default, the Ticket directories in `work`. Default `~/Library/Application Support/claude-superagent`. Back it up before upgrades |
| `port` | Panel and API port on `127.0.0.1`. Default 4317 |
| `backend` | `cli` (default) or `sdk` |
| `claudePath` | The `claude` executable, for `cli`. Default `claude` |
| `idleTtlMs` | How long, in milliseconds, a worker's `claude` process may sit idle (no turn, no background task) before it is closed; the next input resumes it with `--resume`. Default 120000, 0 keeps processes open. Read at startup, `cli` backend only |
| `models` | `orchestrator` (default `opus`) and `worker` (default `sonnet`) |
| `limits` | `promptMaxChars`, `admissionContextMaxPages`, `admissionContextTimeoutMs`: the largest saved prompt configuration, and how many Thread pages one assessment reads within what time |
| `isolation` | `extraDenyPaths`: absolute paths no session may read, beside the built-in secret locations. `allowedDomains`: the hosts sandboxed commands may reach (host names or `*.domain`, optional `:port`; no IP, loopback or `localhost`), replacing the default list in [examples/config.example.json](../examples/config.example.json). `agentSecretPaths`: the agent CLIs' own credential directories, closed to the Read tool and to the main Session's shell; default `~/.config/gh-agent` and `~/.lark-cli-superagent`. Read at startup |
| `attribution` | `true` keeps Claude Code's commit trailer and pull request line in workers' work. Default `false`. Read at startup |
| `sources.feishu.enabled` | Turns the Feishu Source on |

The file is re-read when it changes; `stateDir` applies after a restart. Invalid values or unknown keys prevent startup (a changed file that does not validate keeps the last good values); the log names the key. The file never holds secrets.

## Start and stop

```sh
scripts/superagent start
scripts/superagent status
scripts/superagent logs -f
```

`start` bootstraps the LaunchAgent (`launchctl bootstrap gui/<uid>`; `kickstart` if already loaded) and waits up to one minute for the runtime to become ready or report a setup requirement. `restart` runs `launchctl kickstart -k`. `stop` runs `launchctl bootout`, which also stops KeepAlive restarts until the next `start`. `logs` tails `~/Library/Logs/claude-superagent/*.log`.

`status` prints the job's process id, health and setup problems. For another port or configuration file, use `--url` and `--config`, or set `SUPERAGENT_URL` and `SUPERAGENT_CONFIG`. It reads `GET /orchestrator/api/health` on `127.0.0.1:<port>`.

`status`, `start` and `restart` exit with one of four codes:

| Code | Meaning |
| --- | --- |
| 0 | The service runs normally |
| 1 | It does not run, does not answer, or its runtime reports an error; a restart may fix it |
| 2 | It runs, but a part other than the runtime, such as a Source or a Policy sync (`sync:<source id>`), reports an error; a restart does not fix it |
| 3 | It runs and waits for setup; a restart does not fix it |

A Source that is still starting counts as normal operation. So does a Feishu bot that setup could not check. Open `http://127.0.0.1:4317/`, then choose **Superagent** in the sidebar.

## Settings

Setup must succeed before polling or work starts. Overview lists missing requirements and links to their settings. A settings change runs setup again. If you fix something outside the application, such as CLI authentication, choose **Check again**.

1. **Sources.** Set the GitHub repository (`owner/name`) and agent CLI, for example `/home/me/.local/bin/gh-agent`. Requests normally arrive through the agent account's notifications. A new Issue or comment mentioning the account arrives on the next poll; adding a mention by editing an existing Issue body does not. Post a new comment instead. For Feishu, set the bot CLI, chats, each chat's receive-all or mentions-only mode, and whether to receive direct messages.
2. **Policy.** The two example rules can be edited or removed. Under **On each Source**, add the GitHub accounts and Feishu users who may ask for work; until a list has someone, no request can become a Ticket. With Feishu, a chat can be chosen to sync the list from, at startup and on **Sync now**.
3. **Execution.** The directory root and a prepare command. To give each Ticket a checkout of the repository:

   ```sh
   git -C /home/me/src/widgets fetch --no-tags "https://github.com/$SUPERAGENT_GITHUB_REPOSITORY.git" "+${SUPERAGENT_GITHUB_PR_HEAD:-HEAD}:refs/claude-superagent/$SUPERAGENT_TICKET" &&
   git clone --shared --no-checkout /home/me/src/widgets "$SUPERAGENT_DIR" &&
   git -C "$SUPERAGENT_DIR" remote set-url origin "https://github.com/$SUPERAGENT_GITHUB_REPOSITORY.git" &&
   git -C "$SUPERAGENT_DIR" checkout -b "agent/$SUPERAGENT_NAME" "$(git -C /home/me/src/widgets rev-parse "refs/claude-superagent/$SUPERAGENT_TICKET")"
   ```

   Each Ticket gets its own clone, not a `git worktree`: the sandbox lets a worker in a linked worktree write the shared `.git` of the source clone, where a replace ref or a graft would change the base of every later Ticket. `--shared` borrows the source clone's objects (measured on a 166 MB repository: 0.95 s and under 1 MB of `.git`, as fast as a worktree), so keep the source clone for this alone, and never prune or `gc` away objects a Ticket uses: the `refs/claude-superagent/<ticket>` ref keeps its base, so delete that ref only with the Ticket's directory. `git clone --reference-if-able /home/me/src/widgets --dissociate` copies the objects instead (2.4 s and the repository's full size per Ticket) and leaves nothing to keep.

   List personal CLIs, such as one signed in to your own account, as blocked commands.
4. **Prompts.** Set the team sections: the GitHub disclosure line, review bots, the commit author and the auto-merge condition.

### Management API

The panel uses a local HTTP API that agents can also call. `SETUP.md` uses it to save settings, and the service script reads `GET health` and `GET state`.

Send requests to `http://127.0.0.1:<port>/orchestrator/api/` with `x-orchestrator-request: 1`. The host must be `127.0.0.1:<port>` or `localhost:<port>`. Missing headers or an `Origin` from another site receive 403.

API saves have the panel's permissions. They can change execution environment and setup account fields, unlike saves made through the main Session's tools.

Agents may rely on these routes and fields. The other routes in `src/app/api.ts` serve the panel and change with it.

| Request | Answer |
| --- | --- |
| `GET state` | What every page reads: `setup`, with `problem` and `feishuProblem`, each `null` or a setup problem with `place`, `code`, `values` and `detail`, and `accounts` once setup resolved them; `health`, an entry per part, below, with `state` (`starting`, `ready`, `paused` or `error`), `detail` and `at`; `load`, the Executor Sessions `running`, the Tickets `queued` and `maxWorkers`; `paused`; and `masterId` |
| `GET settings` | `blocks`: `policy`, `eval` and `executor`, each with its `value` and its `revision`; `sources`: the Source instances, each with `id`, `kind`, `installed`, its block's `value`, `{"enabled": …, "config": {…}}`, and `revision`, its kind's form, and its setup `problem` when it has one; `policyVersion`; and `environment`, the execution environment's `root` and `variables` |
| `GET sources` | Each Source's status: `state` (`missing`, `off`, `error`, `setup`, `starting`, `paused` or `ready`), the `health` of its parts, its setup `problem`, the last day's `stats`, the Triggers it `filtered` in that day, and the messages it `dropped` in that day, newest drop first, each with its `channel`, `preview`, `ticket` (`id` and `title`) when it was for one, its `thread` when the store has it, and `dropped.at` and `dropped.reason`, `channelGone` or `channelIgnored` |
| `PUT settings/<block>` with `{"value": …, "revision": n}` | Saves one block: `saved`, the block's new `revision`, `policy_changed` and `restarting`. `value` is the whole block, as `GET settings` holds it; a missing key takes its default |
| `POST executor/pause` with `{"paused": true}` or `false` | Pauses or resumes processing: `paused` |
| `POST setup/check` | Runs setup again by restarting claude-superagent: `restarting: true`. Refused when setup has nothing to fix |
| `POST policy-sync/<source id>` | Syncs that Source's allowed list now: `policy`, the Source's part as saved |
| `GET prompts`, `PUT prompts` with `{"config", "baseRevision"}` | Reads the prompt configuration: `current`, with its `revision` and `config`, `defaults`, `sections`, the team sections in the order Sessions read them, `skillName`, the pattern of a team skill's name, `builtin`, the names a team skill cannot take, and `skillPrefix`, which Sessions load a skill's name under. Or saves it: the new `revision` |
| `POST tickets/<id>/retry`, `POST tickets/<id>/stop` | Retries or stops a Ticket, as the panel does |

Health entries are grouped by responsibility:

| Entry | Reports |
| --- | --- |
| `runtime` | The application itself |
| `models` | Sessions waiting on a model-budget retry |
| `evals` | Unavailable Evals from the last hour with no later judgement or dismissal |
| `assessment`, `launch`, `delivery`, `relay`, `notice`, `reply` | Stored work described in [003 Execution](003-execution.md); delivery counts waiting work, while reply covers Channel messages |
| `worker` | Executor Session event handling; appears after its first failure |
| `github`, `feishu`, `history` | Source polling, events and history recovery |
| `sync:<source id>` | Allowed-list synchronization |

A refusal has a status and `error`, its English text:

- 400: an invalid value (`issues`, each with its `path`), a failed account check (`setup`), a fixed refusal (`code` and `values`), or a body that is not JSON or is too large.
- 404: something that does not exist.
- 409: a stale revision.
- 500: anything else.

The blocks:

- `source:github`, `source:feishu`: `{"enabled": true, "config": {…}}`. GitHub's config has `repository` and `cli`, and the switches `observeIssues`, `observePulls`, `observeComments` and `observeCi`, off by default, which receive every new Issue, new pull request and comment in the repository and the default branch's CI; Feishu's has `cli`, `chats` as `[{"chatId": "oc_…", "name": "…", "listen": "mentions"}]` (or `"all"`), `directMessages`, and `otherChats` as `"none"` or `"mentions"`.
- `policy`: `{"rules": […], "sources": {"github": {"allowed": [{"id": "<login>"}], "bots": [{"id": "dependabot[bot]"}]}, "feishu": {"allowed": [{"id": "ou_…", "name": "…"}], "syncChat": "oc_…", "admission": {"oc_…": {"unlistedAddressed": "explicit"}}}}}`. `bots` lists the bots whose messages may become inferred candidates. An `admission` row is keyed by chat id, `other` or `direct` for Feishu, and by `issues`, `pulls`, `comments` or `ci` for GitHub; an unset cell takes its default (see [002 Authorization](002-authorization.md)).
- `eval`: `mode`, `timeoutSeconds` and `model`.
- `executor`: `model`, `maxWorkers`, `directory`, `prepare` and `blockedCommands`. The processing pause is a setting of its own, `paused`, which `POST executor/pause` sets.

Changing a repository or CLI runs the corresponding setup check first. A failed check returns 400 with details in `setup`. A successful account change, or any save while setup is pending, returns `restarting: true`. The API is temporarily unavailable while the application restarts.

```sh
api=http://127.0.0.1:4317/orchestrator/api
rev=$(curl -s -H 'x-orchestrator-request: 1' $api/settings | jq '.sources[] | select(.id == "github") | .revision')
curl -s -X PUT -H 'x-orchestrator-request: 1' -H 'content-type: application/json' $api/settings/source:github \
  -d "{\"value\": {\"enabled\": true, \"config\": {\"repository\": \"acme/widgets\", \"cli\": \"$HOME/.local/bin/gh-agent\"}}, \"revision\": $rev}"
```

## Setup checks

Setup runs its probes through the same subprocess service as worker shells. It removes environment variables whose names contain KEY, PASSWORD, SECRET or TOKEN.

Setup verifies the GitHub repository and the agent's push access, writes the worker environment, and checks that git uses only the agent credentials for github.com. A Feishu setup failure disables only the Feishu Source.

The process environment that setup writes:

- **Command shims** in `<stateDir>/worker-bin`, first on `PATH`: `gh` runs the agent's CLI; `lark-cli` runs the bot's CLI; blocked commands fail. A shim removes its own directory from `PATH` before it runs its target.
- **git configuration** in `<stateDir>/worker-gitconfig`: replaces the operator's global and system git configuration. It selects the agent CLI as the github.com credential helper, rewrites GitHub SSH addresses to HTTPS and defines Git LFS filters. Personal git settings such as an HTTP proxy do not apply. No commit identity is set here, git never prompts for credentials, and `GH_TOKEN` and `GITHUB_TOKEN` are removed.

A file in `worker-bin` or `worker-gitconfig` that claude-superagent did not write stops setup. A Ticket directory inside a git repository whose own configuration adds credentials fails the Ticket.

## Try it

From an allowed GitHub account, open an Issue or post a comment containing `@<agent login> <request>`. Within a polling interval (one minute by default), Overview should show a Ticket. The agent acknowledges the request, works in its own Session and directory, and delivers in the original conversation. For Feishu, mention the bot in a configured chat.

## Upgrade

1. Wait until no Executor is in the middle of a turn.
2. Back up `<stateDir>/orchestrator.sqlite`.
3. Run `git pull && pnpm install && pnpm build`, as `superagent`.
4. Check `claude --version` against the prerequisites.
5. Run `scripts/superagent restart` and inspect its status.

A restart ends running Assignments and starts replacements with recovery notes. Team text and overridden prompt parts are retained; parts without overrides follow the new defaults. Review parts marked **Default updated** after upgrading.

A database migrated by a newer version cannot be opened by an older one. Rollback therefore requires the pre-upgrade backup.

## Troubleshooting

Setup problems appear on the overview with a link to the fix, in the panel's language; the log and the API show the English text below.

| Symptom | Cause and fix |
| --- | --- |
| `status` exits 1 | The job is not loaded, has no process, does not answer, or its runtime reports an error. `launchctl print gui/$(id -u)/kr.ingstory.claude-superagent` shows the job; `scripts/superagent logs` shows the cause. Then `restart` |
| `status` exits 2 | A part reports an error, which a restart does not fix: the output names each part with its detail; each part clears its own entry once it works again |
| `status` exits 3 | Setup waits: the output says what is missing, and the overview links to the setting that fixes it |
| `launchctl bootstrap` fails with `Input/output error` | The plist is invalid or the job is already loaded: run `plutil -lint` on it, or `scripts/superagent stop` first |
| The job exits at once and respawns | Check `stderr.log`: usually a wrong path in `ProgramArguments`, `node` missing from `PATH`, or an invalid configuration |
| `claude` is not signed in, or setup reports a Claude login problem | Sign in again as `superagent` (`claude`), in a GUI session so the keychain is reachable |
| `The agent GitHub CLI is not set.` | Set the agent's CLI on the GitHub card |
| `The agent GitHub CLI was not found.` | Set the wrapper's absolute path, or a command name on `PATH` |
| `The agent GitHub CLI cannot read its account` | Sign the wrapper in with `auth login` as `superagent` |
| `@… cannot read …` or `@… cannot push to …` | Give the agent account write access to the repository |
| `The GitHub Source names no repository.` | Set the repository, `owner/name`, on the GitHub card |
| A Ticket fails with `The prepare command failed: …` | The output names the cause, such as a wrong clone path; fix the command, then retry the Ticket |
| A Ticket's clone reports `error: unable to read <sha>` or `missing blob` | The source clone lost objects the Ticket's `--shared` clone borrows, usually through `git gc` after its `refs/claude-superagent/<ticket>` ref was deleted; fetch the branch into the Ticket's clone again, or use `--dissociate` in the prepare command |
| `git does not read the github.com credential configuration claude-superagent writes` | Install git 2.32 or later |
| A Ticket fails with `The git configuration of the repository in … sets …` | Remove the named credential or `http.*.extraheader` settings from the clone's `.git/config` |
| `… was not written by claude-superagent` | Move the named file out of `<stateDir>/worker-bin` or `<stateDir>/worker-gitconfig`, or choose another `stateDir` |
| `The bot lark-cli allows user identities` | Point the Feishu Source at a bot-only configuration, as in Feishu bot above |
| `The bot lark-cli does not work.` or `The bot identity of app … is …` | Check the configuration's app id and secret |
| `The Feishu bot is not a member of the chat.` | Add the bot to the chat in the chat's settings; the next attempt succeeds |
| `… timed out after 90 s`, `… was stopped by …`, `… exited with code …` or `… could not run: …` | A CLI failed without printing why; run the named program by hand as `superagent` to see its own message |
| The panel says claude-superagent is not answering | It is restarting, or did not start because of its configuration; the log names the cause |
| `claude-superagent configuration has keys it does not use` (log) | Remove the named keys; the message says where each value lives now |
| Nothing happens after a mention | Check that the author is on the Source's allowed list, the Source is on, and processing is not paused. On GitHub, a mention added by editing an Issue's body is not received; mention the agent in a comment |
