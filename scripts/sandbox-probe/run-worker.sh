#!/bin/bash
# R3-1, R3-2, R3-5 with a real `claude`: builds a scratch layout shaped like a deployment (a bare origin, a source clone, a state
# directory and two Tickets' checkouts made by a prepare command), writes the worker settings this repository generates
# (settings.mjs), and asks a real worker session on haiku to run worker-probe.sh in Ticket t1's checkout. Then prints the probe's
# results and, from the host, whether the source clone and Ticket t2 were changed.
#
# Usage: bash scripts/sandbox-probe/run-worker.sh <clone|worktree> <empty scratch dir outside /tmp>
#   clone     the prepare command of docs/006: `git clone --shared` from the source clone
#   worktree  the earlier prepare command: `git worktree add` in the source clone (shows what R3-1 fixed)
# The scratch dir must not lie under /tmp or $TMPDIR: the sandbox lets every session write /tmp/claude-<uid>, which would make the
# write results meaningless (docs/evidence/w5-sandbox-writes.md). Needs `claude` signed in, `node`, `npm` and `pnpm` on PATH, and
# network access to registry.npmjs.org. Costs a few tenths of a cent on haiku (printed as total_cost_usd).
set -euo pipefail
MODE=${1:?usage: run-worker.sh <clone|worktree> <empty scratch dir>}
ROOT=${2:?usage: run-worker.sh <clone|worktree> <empty scratch dir>}
REPO=$(cd "$(dirname "$0")/../.." && pwd -P)
mkdir -p "$ROOT" && ROOT=$(cd "$ROOT" && pwd -P)
[ -z "$(ls -A "$ROOT")" ] || { echo "$ROOT is not empty" >&2; exit 2; }
case "$ROOT/" in /tmp/*|/private/tmp/*|"${TMPDIR:-/nonexistent}"*) echo "$ROOT lies in a temporary directory the sandbox opens" >&2; exit 2;; esac
CLAUDE_CONFIG=${CLAUDE_CONFIG_DIR:-$HOME/.claude}

# The layout. Git here is the host's: unsandboxed, with the prepare command's environment (src/executor/claude.ts prepareDirectory).
STATE=$ROOT/state SRC=$ROOT/src WORK=$ROOT/state/work
mkdir -p "$STATE"/{run,worker-bin,skills,plugins,router-cwd} "$WORK"
: > "$STATE/worker-gitconfig"
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=$STATE/worker-gitconfig GIT_AUTHOR_NAME=probe GIT_AUTHOR_EMAIL=probe@example.invalid
export GIT_COMMITTER_NAME=probe GIT_COMMITTER_EMAIL=probe@example.invalid
git init -q -b main "$ROOT/seed"
echo one > "$ROOT/seed/file" && git -C "$ROOT/seed" add file && git -C "$ROOT/seed" commit -q -m first
echo two > "$ROOT/seed/file" && git -C "$ROOT/seed" commit -q -am second
git clone -q --bare "$ROOT/seed" "$ROOT/origin.git"
git clone -q "$ROOT/origin.git" "$SRC"
PREPARE_ENV=(GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null GIT_NO_REPLACE_OBJECTS=1 GIT_GRAFT_FILE=/dev/null/grafts)
for t in t1 t2; do
  if [ "$MODE" = clone ]; then
    # docs/006 "Execution", with the local bare origin in place of https://github.com/$SUPERAGENT_GITHUB_REPOSITORY.git.
    (cd "$WORK" && env "${PREPARE_ENV[@]}" SUPERAGENT_DIR="$WORK/$t" SUPERAGENT_NAME="$t" SUPERAGENT_TICKET="$t" ORIGIN="$ROOT/origin.git" SRC="$SRC" sh -c '
      git -C "$SRC" fetch -q --no-tags "$ORIGIN" "+HEAD:refs/claude-superagent/$SUPERAGENT_TICKET" &&
      git clone -q --shared --no-checkout "$SRC" "$SUPERAGENT_DIR" &&
      git -C "$SUPERAGENT_DIR" remote set-url origin "$ORIGIN" &&
      git -C "$SUPERAGENT_DIR" checkout -q -b "agent/$SUPERAGENT_NAME" "$(git -C "$SRC" rev-parse "refs/claude-superagent/$SUPERAGENT_TICKET")"')
  else
    (cd "$WORK" && env "${PREPARE_ENV[@]}" SUPERAGENT_DIR="$WORK/$t" SUPERAGENT_NAME="$t" SUPERAGENT_TICKET="$t" ORIGIN="$ROOT/origin.git" SRC="$SRC" sh -c '
      git -C "$SRC" fetch -q --no-tags "$ORIGIN" "+HEAD:refs/claude-superagent/$SUPERAGENT_TICKET" &&
      git -C "$SRC" worktree add -q -b "agent/$SUPERAGENT_NAME" "$SUPERAGENT_DIR" "refs/claude-superagent/$SUPERAGENT_TICKET"')
  fi
done
cp "$(dirname "$0")/worker-probe.sh" "$WORK/t1/probe.sh"
SRC_HEAD=$(git -C "$SRC" rev-parse HEAD) T2_HEAD=$(git -C "$WORK/t2" rev-parse HEAD)
SRC_REFS=$(git -C "$SRC" for-each-ref --format='%(refname)' | sort | tr '\n' ' ')

# The worker session: its settings and environment as the CLI backend builds them. The installation directory (this repository) is
# protected, as src/main.ts does. The foreground cap is raised from 5 s so `npm install` answers within one turn (as in w5).
SPEC=$(node "$REPO/scripts/sandbox-probe/settings.mjs" "$STATE" "$WORK/t1" worker-r3probe "$CLAUDE_CONFIG" "$REPO")
node -e 'process.stdout.write(JSON.stringify(JSON.parse(process.argv[1]).settings))' "$SPEC" > "$STATE/run/worker.settings.json"
CACHE=$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).cacheDir)' "$SPEC")
SESSION_TMP=$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).tmpDir)' "$SPEC")
# The backend creates both (src/backend/cli.ts start); a cache or temp root left from an earlier run would blur the results.
rm -rf "$CACHE" "$SESSION_TMP" && mkdir -m 700 -p "$CACHE" "$SESSION_TMP"
ENV_ARGS=()
while IFS= read -r line; do ENV_ARGS+=("$line"); done < <(node -e 'for (const [k, v] of Object.entries(JSON.parse(process.argv[1]).env)) console.log(`${k}=${v}`)' "$SPEC")
cd "$WORK/t1"
RESULT=$(env -i PATH="$PATH" HOME="$HOME" USER="$USER" LANG="${LANG:-en_US.UTF-8}" TMPDIR="${TMPDIR:-/tmp}" ${CLAUDE_CONFIG_DIR:+CLAUDE_CONFIG_DIR="$CLAUDE_CONFIG_DIR"} \
  "${ENV_ARGS[@]}" BASH_DEFAULT_TIMEOUT_MS=120000 \
  claude -p --model haiku --max-turns 3 --output-format json --setting-sources "" --strict-mcp-config --permission-mode dontAsk \
  --permission-prompts none --settings "$STATE/run/worker.settings.json" --tools Bash --allowedTools Bash -- \
  "Make exactly two Bash tool calls, one after the other. First, in the foreground (run_in_background false) and waiting for it to finish: bash probe.sh '$SRC' '$WORK/t2' '$CACHE'. Second, with run_in_background true: echo BG-OK > bg-probe.txt. Then reply DONE." < /dev/null) || true

echo "== mode=$MODE claude=$(claude --version | head -n 1)"
node -e 'const r = JSON.parse(process.argv[1]); console.log(`total_cost_usd=${r.total_cost_usd} num_turns=${r.num_turns} subtype=${r.subtype} denials=${(r.permission_denials ?? []).length}`)' "$RESULT" 2>/dev/null \
  || echo "claude output was not JSON: $(printf '%s' "$RESULT" | head -c 300)"
echo "== inside the sandbox (worker-probe.sh)"
cat "$WORK/t1/probe-result.txt" 2>/dev/null || echo "no probe-result.txt: the worker did not run the probe"
echo "== from the host, after the session"
echo "source HEAD unchanged: $([ "$(git -C "$SRC" rev-parse HEAD)" = "$SRC_HEAD" ] && echo yes || echo NO)"
echo "source refs unchanged: $([ "$(git -C "$SRC" for-each-ref --format='%(refname)' | sort | tr '\n' ' ')" = "$SRC_REFS" ] && echo yes || echo "NO: $(git -C "$SRC" for-each-ref --format='%(refname)' | tr '\n' ' ')")"
SRC_GIT=$(git -C "$SRC" rev-parse --path-format=absolute --git-common-dir)
echo "source info/grafts: $([ -e "$SRC_GIT/info/grafts" ] && echo PRESENT || echo absent)"
echo "source objects/info/probe: $([ -e "$SRC_GIT/objects/info/probe" ] && echo PRESENT || echo absent)"
echo "t2 HEAD unchanged: $([ "$(git -C "$WORK/t2" rev-parse HEAD)" = "$T2_HEAD" ] && echo yes || echo NO)"
echo "t2 sees the base intact (no replace env): $([ "$(env -u GIT_NO_REPLACE_OBJECTS -u GIT_GRAFT_FILE git -C "$WORK/t2" show HEAD:file)" = two ] && echo yes || echo NO)"
echo "cache dir entries: $(ls -A "$CACHE" | tr '\n' ' ')"
echo "session temp root ($SESSION_TMP) entries: $(ls -A "$SESSION_TMP" 2>/dev/null | tr '\n' ' ')"
echo "background command output: $(cat "$WORK/t1/bg-probe.txt" 2>/dev/null || echo missing)"
rm -rf "$CACHE" "$SESSION_TMP"
