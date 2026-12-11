# 003 Execution

This document follows an accepted Ticket through execution, delivery and recovery. It builds on [001 Domain model](001-domain.md) and [002 Authorization](002-authorization.md).

## Ticket stages

Each open Ticket has one stage, determined by what it is waiting for. Read the table from top to bottom; the first matching row wins.

| Stage | Condition | Panel label |
| --- | --- | --- |
| person / delivery | Delivering an Input to the Executor Session failed; it is retried after 2 seconds, then after a delay that doubles up to a minute, and a success, a new Assignment or the Ticket's end clears it | Input undelivered |
| person / answer | It has an Attention | Awaiting answer |
| person / review | The latest Report is `ready` | Awaiting review |
| person / blocked, failed | The latest Report is `blocked` or `failed`, and no person's message reached the Ticket since | Blocked · Failed |
| working / queued | No Assignment, or a pending one | Queued |
| idle | The latest Report is `waiting`, or the Assignment ended | Waiting for a Trigger |
| working | Everything else | Working |

A `person` stage means the Ticket cannot continue without human input. A new human message releases a `blocked` or `failed` Ticket to its Executor, so it moves to the next matching stage, usually `working`.

An `idle` Ticket has finished its turn without an outstanding question. A Trigger on a subscribed Thread can continue it.

## The Executor

Each Ticket gets an Executor Session, a Claude Code session named `worker-<ticket id>`, and a directory named after the Ticket's short name. Directories are created under the configured execution root, which defaults to `<stateDir>/work`.

The machine configuration's `backend` chooses how Sessions run. Both backends use the same profiles and report the same events to the Executor.

| Backend | How a Session runs | Credential |
| --- | --- | --- |
| `cli` (default) | One `claude -p` child process per Session, streaming JSON in and out. Host tools reach it over a loopback HTTP MCP server | The operator's Claude Code login. The host removes `ANTHROPIC_API_KEY`, `GH_TOKEN` and `GITHUB_TOKEN` from the child's environment, and closes a Session whose CLI reports an API key as its credential |
| `sdk` | A `query()` of the Claude Agent SDK inside the host process. Host tools are an in-process MCP server | An API key, billed per token |

Executor Sessions run commands without approval prompts, as the OS user that runs the host: permission mode `dontAsk` with an explicit allow list. A worker's tools are `Bash`, `Read`, `Write`, `Edit`, `Glob`, `Grep`, `WebSearch`, `Skill`, `TodoWrite` and `Agent`, plus the host tools, which the model sees as `mcp__sa__orchestrator_*`. The main Session has only `Bash`, `Read` and `Skill` plus its own host tools, so it cannot edit files. A Session keeps its profile for its life.

Foreground shell commands are capped at 5 seconds for both roles. The profile sets `BASH_DEFAULT_TIMEOUT_MS=5000`, which covers a command without a timeout, and a PreToolUse hook rewrites a `Bash` call's `timeout` to 5000 when the model sets a larger one. Claude Code moves a command that reaches its timeout to a background task instead of killing it. This lets a worker receive new messages at its next step instead of waiting for a long command to finish.

The main Session cannot run background tasks, so a command that reaches the cap is stopped. Its hook also refuses `sleep` and any foreground timeout over 30 seconds.

Worker subagents are started with the worker's `Agent` tool. Whether they inherit the worker's tool limits and the 5-second cap is not verified in this port.

### Background work and worker slots

When a turn ends with background tasks still running, shell commands or subagents, which Claude Code reports as tasks, the Ticket keeps its worker slot and stays working. It is not reported as waiting, and the main Session receives no waiting report. A task that finishes sends a task notification, and the notification wakes the Executor with its result in the same slot. Once a turn ends with no background tasks, the Executor reports waiting normally.

After each turn, background tasks have at most 30 minutes to finish; the host keeps this timer, not Claude Code. At that limit the host stops the remaining shell commands one by one, with a `stop_task` control request on the CLI backend and `Query.stopTask` on the SDK backend, lets subagents continue, and reports the Ticket waiting. The report includes the Executor's last words, which shell commands were stopped and which subagents are still active, and the Executor reads this at its next turn. Only when a backend cannot stop one task does the host close the Session instead, which ends all its tasks, and says so in the report; the next delivery resumes the Session.

A handoff to a person frees the slot immediately and leaves the Report in effect. This applies after a `ready` Report or a question, unless another Input arrived since, and after any `blocked` or `failed` Report.

At handoff, subagents are stopped, unless a person started the turn directly in the Executor Session: its background work follows the same rules as any turn. Shell commands, such as a server offered for review, may continue until the Assignment ends. They hold no slot and are exempt from the host's 30-minute limit, including after later turns. Claude Code's own limit on background commands still applies to them. A finished command cannot be kept from waking the Executor, so the turn it starts runs without a slot, which can briefly exceed the concurrency limit, and ends in the same handoff.

A person can also start a turn by writing directly in the Executor Session. Its background tasks follow the same rules.

When an Assignment ends, its tasks are stopped without waking the Session. The replacement Assignment and its waiting Inputs start after that stop finishes.

Stopping or restarting the host uses the same shutdown path. It closes each worker's Session process, which ends its background tasks and its turn, and waits up to 10 seconds for them. A later start resumes the Session under its Claude session id. Inputs the Session had not yet consumed are retained and delivered again. An Assignment interrupted while busy restarts with a recovery note.

### Differences from the DeepSeek Harness version

The port keeps the rules above and the Ticket's own state, but Claude Code does not offer every mechanism the original relied on:

- **Prompt binding.** A Session's system prompt binds when its process starts, not on every model request. A saved prompt revision, or for the main Session a new Policy version, reaches an idle Session when its next delivery restarts it. A running turn keeps the revision it started with. A Session with running background tasks is not restarted. The next document covers prompt revisions.
- **Subagents at the limit.** As in the original, the 30-minute limit stops only shell commands and subagents run on; a backend that cannot stop a single task makes the host close the whole Session instead.
- **A person's own turns.** The host recognizes a turn a person started in the Executor Session by a consumed message it did not send itself; that record lives in memory and is lost on a host restart.
- **Handed-off commands.** The original exempted them from every limit and never woke the Executor. Here Claude Code's own limit applies, and their end starts a turn.
- **Subagent shell rules.** The original gave subagents a 60-second background rule of their own. Here Claude Code decides, and the 5-second cap is not verified for them.
- **Tool output.** The original pruned old tool results at 8192 characters. Claude Code's own output limits apply instead.
- **Isolation.** Blocked commands are still denied by name, so a program run by absolute path gets past them, as before. The boundary that holds is the dedicated macOS user, the sandbox, the write block and the deny rules described in the deployment guide.
- **Taking over a Session.** What happens when a person and the host write to the same Claude session file at once is not verified, so the host never lets them overlap: see Taking over a Session below.

### Idle processes

A worker's `claude` process that is idle, with no running turn, no running background task and no task left to a person at a handoff, is closed after `idleTtlMs` (machine configuration, default 2 minutes, 0 keeps it). The next delivery starts it again with `--resume`, under the prompt revision then current, and the restart costs the time Claude Code needs to start and load its MCP server, which is not measured here. The count starts again at any activity of the Session. The main Session is not closed this way, because notices for it are dropped while it is not running. The SDK backend does not close idle sessions.

### Taking over a Session

A person who wants to work in a Ticket's Executor Session turns on **Take the Session over** on the Ticket page and runs the `claude --resume <session id>` command shown there. Turning it on stores a flag (key `takeover:<ticket id>`, kept across restarts) and closes the Session's process once its running turn ended; a turn is never cut, and the page shows the takeover as pending until the process is gone. Background tasks end with the process. While the flag is on, no process of the Session is started, and launches and Input deliveries wait: Inputs stay on the Ticket as undelivered, as while processing is paused, and a transient-failure retry waits. Turning it off queues the held launch or deliveries, and the next delivery resumes the Session, which then holds what the person did in it. A person who works in the Session without the switch is not stopped, but the host may then start its own process in it.

### Preparing a Ticket directory

Before the first Assignment, if the Ticket directory does not exist, the prepare command runs once with `sh` in the execution root. It has ten minutes to finish. Without a prepare command, the worker starts in an empty directory.

A failed command fails the Ticket and records its output. A retry or a person's message on one of the Ticket's Threads tries preparation again. A typical command makes the Ticket its own `git clone --shared` of a local clone; a linked `git worktree` would let the worker write the shared `.git` that later Tickets start from (`docs/006-deployment.md`). A pull request belongs to the Ticket when its branch's last path segment matches the Ticket's short name.

### Concurrency

A Ticket holds a worker slot from the start of a launch, including preparation, or from the delivery that wakes its idle Executor. It also holds the slot throughout an active turn.

The configured concurrency limit applies to these slots, with one extra slot for a person's message or a status request. Such a wake can use the extra slot when normal slots are full, and takes the next free slot before a new launch. New work therefore cannot prevent a person from continuing an existing Ticket.

Other Inputs, such as CI results, wait for a normal slot. A launch waits in `working / queued` until a slot is free. Launches run concurrently, so a slow prepare command delays only its own Ticket.

### Execution variables

The prepare command and Executor instructions receive the same execution variables. The command reads environment variables; the Executor reads their values and descriptions in its prompt. None contains credentials.

| Variable | Registered by | Value |
| --- | --- | --- |
| `SUPERAGENT_DIR`, `SUPERAGENT_NAME`, `SUPERAGENT_TICKET` | Executor | The Ticket's directory, short name and id |
| `SUPERAGENT_BLOCKED_COMMANDS` | Executor | Commands the Executor may not run |
| `SUPERAGENT_GITHUB_REPOSITORY` | GitHub | The repository the Source watches, `owner/name` |
| `SUPERAGENT_GITHUB_ACCOUNT`, `SUPERAGENT_GITHUB_COMMIT_EMAIL` | GitHub | The agent account and its commit email |
| `SUPERAGENT_GITHUB_NUMBER`, `SUPERAGENT_GITHUB_PR_HEAD` | GitHub | The Issue or pull request that started the Ticket, and its head ref when it is a pull request |
| `SUPERAGENT_FEISHU_BOT`, `SUPERAGENT_FEISHU_CHAT` | Feishu | The bot, and the chat that started the Ticket |

Ticket-specific values come from its directory and originating Trigger. Other values come from the current deployment settings. Only the panel can change execution environment settings; text sent to the main Session cannot change the configured shell command.

Workers reach GitHub through the agent account's `gh` and Feishu through the bot's `lark-cli`. Blocked commands fail when invoked by name.

These wrappers and directories establish defaults, not a security boundary. A worker can still execute a program by absolute path. The deployment guide describes the isolation that does hold: a worker writes only in its own Ticket directory, cannot read secrets, the database or other Tickets' directories, and reaches only the allowed hosts.

## Merging

Auto-merge is governed by the **Delivery requirements** prompt. The host has no merge-specific decision logic.

By default, the Executor never enables auto-merge as the agent account: GitHub attributes the merge to whoever enabled it. Delivery requirements must name another account's CLI for merging. Without one, people merge the pull request.

The default instructions allow auto-merge only for a pull request opened for the Ticket, when it is ready, the required approvals cover the head commit, and additions plus deletions total fewer than 200 lines. Before pushing another revision, the Executor withdraws auto-merge.

Reviews without a body, such as approvals, also arrive as Triggers and can wake an Executor waiting for review. These instructions govern the agent, not GitHub's merge rules. To enforce approvals, require them in branch protection and dismiss stale approvals. Omit the merge CLI or remove the auto-merge paragraph to require manual merging.

## How a Ticket ends

- **Ready without a pull request:** a `ready` Report ends the Ticket as completed.
- **Nothing to do:** an Executor that finds no work for a person to act on, such as a request that does not reproduce or is superseded, reports `dropped`. The Ticket ends without a message, unless a matched rule asks for one, and a person's later message on its Threads resumes it.
### Pull requests

A Ticket follows the pull request it started from once its Executor reports it. It also follows each pull request opened from its branch once reported by the Executor or found by the GitHub Source. Reopened pull requests are followed again.

The Ticket is done when none of the pull requests it opened remain open. If it opened none, all pull requests it follows must be closed. It then ends with the outcome of the last relevant close and keeps its Subscriptions, allowing a later human comment to resume it.

A close does not end the Ticket while resumed, retried or recovered work is unfinished. It also waits if the Executor acknowledged or answered a follow-up it owns but has not since made a non-progress Report or ended a turn after reading that message. A later `ready` Report ends the Ticket once the same pull-request completion rule is satisfied.

Chat Channels receive one final notice about the pull-request outcome. GitHub already displays the outcome on the pull request itself. Removing a Ticket's Subscription to a pull request also stops it following that pull request.

"Awaiting review" therefore means a `ready` Report with a pull request.

### Follow-ups and context Threads

The Executor decides human follow-ups on its Ticket's own Threads. It handles in-scope requests and hands back requests beyond its scope or for another Ticket. Once no Executor owns the message, it becomes a candidate for the main Session. The main Session may otherwise act on the follow-up only to stop work at the person's request.

An Input counts as read after the Session reports it consumed in a turn and subsequently reports or ends a turn. When a Ticket ends, unread messages that were not acknowledged, answered or handed back return to Eval, as described in [002 Authorization](002-authorization.md). Read messages left without action, such as thanks, do not.

Threads followed only for context still deliver messages, but do not give the Ticket ownership of human follow-ups or resume ended Tickets. Those messages can be assessed independently.

Sources poll subscribed Threads while a live Ticket subscribes, and for two weeks after the later of the last Trigger and the subscribing Tickets' end. Afterwards, messages arrive only through ordinary intake: GitHub notifications or Feishu live events.

## Failure and recovery

### Executor blocked or failed

When an Executor Session reports `blocked` or `failed`, or fails to start or errors, which records `failed`, the Ticket takes no automatic Input.

A passing failure of the model provider or the network, an HTTP 408, 429 or 5xx or a refused, reset or timed-out connection, is tried again first, three times with a growing backoff: a launch runs again, and a worker whose turn failed is told to go on; a failed prepare command is not tried again. Claude Code's own retries of the model API come first and show on the `models` health entry. Repeated `rate_limit` results, or a usage-limit signal, are a budget hold and do not fail the Ticket. Any other failure that is not passing, such as an authentication error or a turn that hit its turn or budget limit, fails it. A turn that ends `error_during_execution`, which is what an interrupted turn ends with, is not passing when the host interrupted, stopped or closed it, unless it carries a 408, 429 or 5xx status or a passing model error. One the host did not ask for, with no status and no model error, is passing and tried again within the same limit.

A budget hold stops all Claude work until the limit resets: launches, Input deliveries, relays to the main Session and candidate deliveries wait, and the workers it stopped are told to go on after. A restart during the hold keeps it.

A process can end after it was handed a message and before a turn took it, such as an Input just delivered. The message is not in the conversation the Session resumes, so it is sent again, also when the process ended outside a turn; for a turn the end cut, before the word to go on. When the process keeps ending before it takes what it was sent, three times in a row, the Ticket fails.

Once failed, CI and bot messages are recorded on it, but they are not delivered and do not wake the Session.

Its tools stay available, so a person can continue in the Session directly.

A launch that failed is not tried again on its own.

A person's message, a later Report that is neither `blocked` nor `failed`, or a retry ends the hold.

It is worked out from the stored Reports and Inputs, so a restart keeps it.
### Retry

Available while an open Ticket is in `person / delivery`, `person / blocked` or `person / failed`: a new Assignment, which starts its worker again and takes the Inputs that wait, is the remedy for each.

Once a person's message reached a blocked or failed Ticket, the Executor has the message, so the Ticket shows as working, or as queued when a failed launch starts again, and offers no retry, unless delivering that message failed.

A retry ends the current Assignment and starts a new one in the same Executor Session, directory, branch and pull request.

The Executor model and effort apply when a Session's process starts; a running process keeps its own.
### Restart

Running Assignments end with "host restarted" and new ones start with a recovery note that tells the Executor to check its directory, git history and GitHub before repeating any outside action, oldest Ticket first.

Assignments that are waiting, ready, blocked or failed stay as they are, unless an Input reached them after that Report, in which case they start again too.

Sessions, directories, Subscriptions, pending messages and the stored work below survive a restart. A Session survives as a Claude session whose id derives from its name, so the next start resumes it. The Store also keeps which messages each Session reported consumed: a message consumed by a turn the restart cut off counts as read once a Report or the end of a turn follows, while one the Session had not consumed counts as unread.

A retry or a restart gives the new Assignment again the messages delivered to the Assignment it replaces that its Session did not consume. Each message carries an id derived from its request, so the Session takes a request once.
### Stored work

What claude-superagent does after a decision, such as relaying a candidate, a follow-up or a report to the main Session, launching an Assignment or delivering an Input, is stored first and done afterwards.

A relay or a delivery that fails, such as when its Session cannot be reached, is retried after 2 seconds, then after a delay that doubles up to a minute; a launch that fails fails its Ticket, unless the failure was a passing one, as above.

Each kind of work reports an error among the overview's system problems only after one item failed three times in a row; a failed Input delivery shows on its Ticket instead.

Relays to the main Session keep their order, and so do notices; a failed one holds back the later ones of its kind.
### Source failure

The GitHub Source reads each Issue, pull request and Thread on its own: a failed read keeps its error on its Thread, is read again on the next poll, and counts towards an error of the Source, which it reports after three failed polls in a row by default; any successful poll resets the count.

GitHub answers 404 also when the agent lost access to a private repository, so a 404 is retried.

A notified Issue or pull request whose reads keep failing is dropped a day after its first failed read, and at once when GitHub reports it as deleted; it then no longer fails the poll, its Thread keeps the error, and the Source's state names it.

Its read position stays where it was, so a later notification or a poll of its Thread reads what the failed reads missed.

The Feishu event consumer reports every failure, and polling of subscribed topics keeps each failure on its Thread.

A malformed item in a GitHub list or a Feishu page is skipped, and the Source's state counts it.
### Channel failure

Outgoing messages are stored and sent as stored work, retried with backoff from 5 seconds, doubling up to 300.

A Ticket's messages to one conversation go out in the order they were queued, so its acknowledgement comes before its later answer or result: a message waits while an earlier one of the same Ticket to the same conversation has not gone out, until that one has failed three times in a row and shows as a problem.

Messages of other Tickets, and messages of no Ticket, do not wait for it.

A message with failed attempts is a system problem until it goes out or is withdrawn.

A message is dropped only when its Source no longer listens to the conversation, or when the Source answers that the conversation can never receive it; while its Source is off, it waits.

The Sources answer that for a deleted Issue or a locked conversation on GitHub, and for a recalled message or one Feishu no longer finds on Feishu.

A reply to a review comment that no longer exists goes to the pull request's conversation instead.

A dropped message keeps its record, with when and why it was dropped and the Ticket it was for, so it is never queued again; a dropped acknowledgement reads as dropped, not sent.
### Pause processing

Stops dispatch, new Evals, Eval timeouts, Input delivery and replies; a launch already under way waits until processing resumes.

Sources keep recording Triggers, and a running Executor turn is not interrupted.

A person's message to an ended Ticket waits: the first pass after the pause resumes the Ticket, if its Mandate holds under the Policy then.

An Eval in progress does not expire during a pause, nor during a usage limit hold; its deadline moves later by their length.
### Invalid configuration

A stored Source configuration that its kind rejects disables that Source instance.
