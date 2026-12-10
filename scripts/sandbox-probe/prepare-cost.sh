#!/bin/bash
# R3-1: what each way of giving a Ticket its own checkout costs in time and disk, starting from a local clone of a real repository.
# Compares a linked worktree (the old docs/006 prepare), `git clone --shared` (the new one) and `git clone --reference-if-able
# --dissociate` (a fully independent copy of the objects). The source repository is only read: the script clones it locally first.
#
# Usage: bash scripts/sandbox-probe/prepare-cost.sh <repository to clone from> <empty scratch dir>
# Prints `<method> seconds=<wall time> git_kb=<size of the checkout's own .git> total_kb=<size of the checkout>`.
set -euo pipefail
REPO=${1:?usage: prepare-cost.sh <repository> <empty scratch dir>}
ROOT=${2:?usage: prepare-cost.sh <repository> <empty scratch dir>}
mkdir -p "$ROOT" && ROOT=$(cd "$ROOT" && pwd -P)
[ -z "$(ls -A "$ROOT")" ] || { echo "$ROOT is not empty" >&2; exit 2; }
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_NO_REPLACE_OBJECTS=1 GIT_GRAFT_FILE=/dev/null/grafts
# A local clone shares the repository's packs through hard links, so this step costs (almost) no disk.
git clone -q --local --no-checkout "$REPO" "$ROOT/src"
BASE=$(git -C "$ROOT/src" rev-parse HEAD)
git -C "$ROOT/src" update-ref refs/claude-superagent/probe "$BASE"
echo "source objects_kb=$(du -sk "$ROOT/src/.git/objects" | cut -f1) commits=$(git -C "$ROOT/src" rev-list --count "$BASE")"

now() { python3 -c 'import time; print(time.monotonic())'; }
measure() { # <method> <checkout dir> <command...>
  local method=$1 dir=$2 start end; shift 2
  start=$(now); "$@" >/dev/null 2>&1; end=$(now)
  local gitdir=$dir/.git
  [ -d "$gitdir" ] || gitdir=$(git -C "$dir" rev-parse --path-format=absolute --git-dir)
  printf '%s seconds=%.2f git_kb=%s total_kb=%s\n' "$method" "$(python3 -c "print($end - $start)")" "$(du -sk "$gitdir" | cut -f1)" "$(du -sk "$dir" | cut -f1)"
}
measure worktree "$ROOT/work/worktree" git -C "$ROOT/src" worktree add -q -b agent/worktree "$ROOT/work/worktree" "$BASE"
measure clone-shared "$ROOT/work/shared" sh -c "git clone -q --shared --no-checkout '$ROOT/src' '$ROOT/work/shared' && git -C '$ROOT/work/shared' checkout -q -b agent/shared $BASE"
measure clone-dissociate "$ROOT/work/dissociate" sh -c "git clone -q --reference-if-able '$ROOT/src' --dissociate --no-checkout '$ROOT/src' '$ROOT/work/dissociate' && git -C '$ROOT/work/dissociate' checkout -q -b agent/dissociate $BASE"
