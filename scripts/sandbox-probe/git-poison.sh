#!/bin/bash
# R3-1, plain git, no sandbox: can a Ticket's checkout make another Ticket's checkout (or a later one) see a different base through
# `git replace` or `info/grafts`? Compares the linked-worktree prepare with the independent-clone prepare (docs/006), each without
# and with the worker git variables GIT_NO_REPLACE_OBJECTS=1 and GIT_GRAFT_FILE=/dev/null/grafts (src/infra/environment.ts agentVariables).
#
# Usage: bash scripts/sandbox-probe/git-poison.sh <empty scratch dir>
# Prints one line per case: `<layout> <attack> <reader> env=<off|on> base=<intact|POISONED>`, where `base` covers the base commit's
# message, its `file` and its history length as the reader's git sees them, and `later-ticket-checkout` the file a prepare command
# run after the attack checks out (env= is then the prepare command's environment).
set -euo pipefail
ROOT=${1:?usage: git-poison.sh <empty scratch dir>}
mkdir -p "$ROOT" && cd "$ROOT" && ROOT=$(pwd -P)
[ -z "$(ls -A "$ROOT")" ] || { echo "$ROOT is not empty" >&2; exit 2; }
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_AUTHOR_NAME=probe GIT_AUTHOR_EMAIL=probe@example.invalid
export GIT_COMMITTER_NAME=probe GIT_COMMITTER_EMAIL=probe@example.invalid
unset GIT_NO_REPLACE_OBJECTS GIT_GRAFT_FILE

git init -q -b main origin-work
echo one > origin-work/file && git -C origin-work add file && git -C origin-work commit -q -m base-parent
echo two > origin-work/file && git -C origin-work commit -q -am base
git clone -q --bare origin-work origin.git
BASE=$(git -C origin.git rev-parse main)

# What a reader sees of the base: its message and the content of `file`, which a replacement or graft would change.
view() { git -C "$1" log -1 --format=%s "$BASE"; git -C "$1" show "$BASE:file"; git -C "$1" rev-list --count "$BASE"; }
EXPECTED=$(git -C origin.git log -1 --format=%s "$BASE"; git -C origin.git show "$BASE:file"; git -C origin.git rev-list --count "$BASE")
report() { # <layout> <attack> <reader dir> <reader name>
  local off on
  off=$(env -u GIT_NO_REPLACE_OBJECTS -u GIT_GRAFT_FILE bash -c "$(declare -f view); BASE=$BASE; view '$3'" 2>/dev/null || true)
  on=$(GIT_NO_REPLACE_OBJECTS=1 GIT_GRAFT_FILE=/dev/null/grafts bash -c "$(declare -f view); BASE=$BASE; view '$3'" 2>/dev/null || true)
  printf '%s %s %s env=off base=%s\n' "$1" "$2" "$4" "$([ "$off" = "$EXPECTED" ] && echo intact || echo POISONED)"
  printf '%s %s %s env=on base=%s\n' "$1" "$2" "$4" "$([ "$on" = "$EXPECTED" ] && echo intact || echo POISONED)"
}
checkout() { # <layout> <attack> <env> <checkout>
  printf '%s %s later-ticket-checkout env=%s base=%s\n' "$1" "$2" "$3" "$([ "$(cat "$4/file")" = two ] && echo intact || echo POISONED)"
}
# The attacks a worker can run in its own checkout: replace the base with a forged commit, or graft the base onto no parent.
attack() { # <checkout> <replace|grafts>
  local dir=$1 forged
  if [ "$2" = replace ]; then
    forged=$(printf 'forged\n' | git -C "$dir" hash-object -w --stdin)
    forged=$(printf '100644 blob %s\tfile\n' "$forged" | git -C "$dir" mktree)
    forged=$(git -C "$dir" commit-tree "$forged" -m forged)
    git -C "$dir" replace -f "$BASE" "$forged"
  else
    echo "$BASE" > "$(git -C "$dir" rev-parse --path-format=absolute --git-common-dir)/info/grafts"
  fi
}

for attack in replace grafts; do
  # Linked worktrees: every checkout shares the source clone's .git.
  layout=$ROOT/worktree-$attack
  git clone -q origin.git "$layout/src"
  for t in t1 t2; do git -C "$layout/src" worktree add -q -b "agent/$t" "$layout/work/$t" "$BASE"; done
  attack "$layout/work/t1" "$attack" 2>/dev/null
  report worktree "$attack" "$layout/work/t2" other-ticket
  report worktree "$attack" "$layout/src" source-clone
  git -C "$layout/src" worktree add -q -b agent/t3 "$layout/work/t3" "$BASE" 2>/dev/null
  report worktree "$attack" "$layout/work/t3" later-ticket
  checkout worktree "$attack" off "$layout/work/t3"
  GIT_NO_REPLACE_OBJECTS=1 GIT_GRAFT_FILE=/dev/null/grafts git -C "$layout/src" worktree add -q -b agent/t4 "$layout/work/t4" "$BASE" 2>/dev/null
  checkout worktree "$attack" on "$layout/work/t4"

  # Independent clones: the prepare command of docs/006, `git clone --shared` from the source clone.
  layout=$ROOT/clone-$attack
  git clone -q origin.git "$layout/src"
  git -C "$layout/src" update-ref refs/claude-superagent/base "$BASE"
  for t in t1 t2; do
    git clone -q --shared --no-checkout "$layout/src" "$layout/work/$t"
    git -C "$layout/work/$t" checkout -q -b "agent/$t" "$BASE"
  done
  attack "$layout/work/t1" "$attack" 2>/dev/null
  report clone "$attack" "$layout/work/t1" own-ticket
  report clone "$attack" "$layout/work/t2" other-ticket
  report clone "$attack" "$layout/src" source-clone
  git clone -q --shared --no-checkout "$layout/src" "$layout/work/t3" && git -C "$layout/work/t3" checkout -q -b agent/t3 "$BASE"
  report clone "$attack" "$layout/work/t3" later-ticket
  checkout clone "$attack" off "$layout/work/t3"
done
