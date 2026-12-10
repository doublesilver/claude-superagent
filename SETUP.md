# SETUP

Instructions for an agent that sets up claude-superagent with its operator. If you are a person, ask your coding agent to read this file and follow it.

## How to run the setup

The setup follows [docs/000-philosophy.md](docs/000-philosophy.md): it takes as little of the operator's attention as possible.

- **Before the first question,** read only this file and `docs/000-philosophy.md`, and run the probe below once. Read nothing else until every answer is collected.
- **Ask one question per message,** about one thing. Wait for the answer before the next one. Skip a question the probe already answers.
- **Keep each message under 300 words,** unless the operator asks for more. Give each question a recommended answer the operator can accept with one word, and one sentence on why it matters.
- **Do not execute while asking.** Collect every answer, then send one message with the full plan, and execute only after the operator confirms it.
- **Never ask for a secret in the chat.** Steps that need the operator's hands, such as creating an account, signing a CLI in or entering an app secret, go into one message with the exact commands to run in their own terminal.
- **Teach the philosophy through the questions,** one sentence at a time, not as a lecture.

## 1. Probe

Run from this checkout, once, and keep the result to yourself:

```sh
id -un; sw_vers -productVersion; node -v; pnpm -v; git --version; python3 --version; gh --version | head -1; claude --version
claude auth status 2>&1 | head -3
gh api user --jq .login
command -v lark-cli
dscl . -list /Users | grep -x superagent
launchctl print "gui/$(id -u)/kr.ingstory.claude-superagent" >/dev/null 2>&1 && echo loaded
```

- **Prerequisites:** Node.js 22.19+ or 24+, pnpm, git 2.32+, Python 3.8+, GitHub CLI 2.48+, and Claude Code 2.1.317+ signed in. A missing one becomes an item of the plan, not a question.
- **Who you run as:** if `id -un` is not `superagent`, the dedicated macOS user does not exist or is not the current user. Everything in the plan runs as `superagent`; creating the user and logging it in once are operator steps (see "The dedicated user" in `docs/006-deployment.md`).
- **Operator login:** the `gh api user` result is the operator's own GitHub login, used as the recommendation in question 5.
- **Existing setup:** `loaded` or an existing `~/.config/claude-superagent/config.json` is an earlier setup: ask whether to continue it, keep its configuration, and read Upgrade in `docs/006-deployment.md`.

## 2. Questions

Ask in this order, one per message, following the flow of work in [docs/001-domain.md](docs/001-domain.md): first where Triggers come from, then who may ask for work there, then what the Executor does with a Ticket. Recommendations are in brackets.

**Sources: where requests come from.**

1. **Sources.** Should the agent take requests from GitHub only, or also from Feishu chats? [GitHub only, unless the team works in Feishu.]
2. **Repository.** Which github.com repository should the agent work on, as `owner/name`?
3. **Agent account.** Which GitHub user account will the agent act as? [A dedicated account, never the operator's own: everything the agent writes appears under this name.] It may not exist yet; creating it is an operator step.
4. With Feishu: **which chats,** by name? The agent looks up their ids after the bot is configured.

**Policy: who may ask for work.**

5. **On GitHub.** Which GitHub logins may ask the agent for work? [Only `<operator login>`: the agent acts only for people on this list, and a short list keeps the team's noise low while the operator learns how the agent behaves.]
6. With Feishu: **who may ask in Feishu?** [Everyone in the first chat, kept in sync with its members.]

**Execution: what the agent does with a Ticket.**

7. **Checkout.** Which local clone of the repository should each Ticket clone from? [A new clone under `~/src/<name>`, used for nothing else; each Ticket gets its own `git clone --shared` of it, as in the Execution step of `docs/006-deployment.md`.]
8. **Commit identity.** Who should the agent's commits name as author? [The agent account, so its work is visibly its own.] Another identity, such as the operator's, goes into the Delivery requirements prompt section.
9. **Auto-merge.** Should the agent enable auto-merge on its own pull requests once they are ready and approved? [No: people merge until the agent's pull requests have been right for a while.] The agent never enables it as the agent account, so with yes it needs the GitHub CLI of another account that may merge: ask the operator to sign one in among the operator steps, and name it in Delivery requirements. With no, remove the auto-merge paragraph from Delivery requirements.
10. **Backend.** Should the agent run on the `superagent` user's Claude subscription (`cli`), or on an Anthropic API key billed per token (`sdk`)? [`cli`: no key to store, and the cost is the subscription. `sdk` only if the subscription does not fit.]

Do not ask about values with a good default; list them in the plan instead:

- the dedicated macOS user `superagent`, the LaunchAgent `kr.ingstory.claude-superagent`, port `4317`, state directory `~/Library/Application Support/claude-superagent`;
- isolation: sandbox on, `Read` deny rules for secret paths, `--setting-sources ""`; models `opus` for the main Session and `sonnet` for workers;
- the bot account with write access only, a separate `GH_CONFIG_DIR`, branch protection on, auto-merge off;
- branch prefix `agent/`;
- accept mode `observe`, which records proactive work without doing it, and the default rules and prompt sections;
- with Feishu: the bot reads only mentions, and direct messages are on.

## 3. Plan

Send one message, under 300 words: what will be installed, the accounts and CLIs, the settings to save, the operator steps, and the defaults. Ask for one confirmation.

## 4. Execute

1. **Operator steps first.** Read "The dedicated user" and "Accounts" of `docs/006-deployment.md`, write the CLI wrappers yourself, then send one message with what only the operator can do, as `superagent` in its own terminal: create the macOS user and log it in once; run `claude` and sign in (for `sdk`, store the key in the Keychain with the `security add-generic-password` command, typed by the operator); create the agent GitHub account, give it write access, accept the invitation, and run `gh-agent auth login`; with auto-merge, sign a CLI in as the account that enables it; for Feishu create and publish the bot app and run the `config init` command with its secret. Wait until the operator says it is done, then check each login with `<wrapper> api user --jq .login`.
2. **Install and start.** As `superagent`, follow the Install, Machine configuration and Start and stop sections of `docs/006-deployment.md`: build, write `config.json` (0600, no secrets) with the backend of question 10, fix the plist paths, then `scripts/superagent start`. With an existing setup, edit the files instead of replacing them. Clone the repository of question 2 if question 7 asked for a new clone.
3. **Settings.** Save them through the Management API of `docs/006-deployment.md`, in this order: the `github` Source, the `feishu` Source if used, the `policy` block with the allowed lists (for Feishu, look up the chat ids with the bot's CLI first), and the `executor` block with a prepare command from the answer to question 7. Then save the prompts with the commit identity of question 8 and the auto-merge answer of question 9 in Delivery requirements. A save that returns `restarting: true` restarts claude-superagent: wait until `scripts/superagent status` no longer exits 1 before the next request, and read the revisions again from `GET settings`.
4. **Failures.** A refused save names the setup problem in its response body. Find it in the Troubleshooting table of `docs/006-deployment.md`, fix it, and continue. Ask the operator only for what you cannot fix yourself.

## 5. Verify and hand over

`scripts/superagent status` exits 0 with no setup problem. Check the isolation once: ask a Ticket's agent to read a canary file outside the repository, and confirm it is refused. Then send one message, under 300 words:

- The panel URL (`http://127.0.0.1:4317/`), and that the **Superagent** entry in the sidebar is where to look.
- How to try it: from an account on the allowed list, comment `@<agent login> <request>` on an issue in the repository. A Ticket appears on the overview within about a minute.
- Three rules for the operator, from the Responsibility section of `docs/000-philosophy.md`: start narrow, tune for less noise, own what the agent says.
- Where to read more: the numbered documents in `docs/`, in order.
