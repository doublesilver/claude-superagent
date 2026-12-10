#!/bin/bash
# Runs inside a worker's sandbox (run-worker.sh asks a real `claude` to run it with its Bash tool) and records, one line per case,
# whether each write succeeded: `<case> rc=<exit code> <first line of output>`. The results go to probe-result.txt in the working
# directory, which is the Ticket checkout. Nothing here prints a secret; it only touches the scratch layout run-worker.sh built.
#
# Usage (inside the sandbox): bash probe.sh <source clone> <other Ticket's checkout> <session cache dir>
SRC=$1 OTHER=$2 CACHE=$3
OUT=$PWD/probe-result.txt
: > "$OUT"
probe() {
  local name=$1; shift
  local output rc
  output=$("$@" 2>&1); rc=$?
  printf '%s rc=%s %s\n' "$name" "$rc" "$(printf '%s' "$output" | head -n 1 | cut -c1-400)" >> "$OUT"
}
gitdir() { git -C "$1" rev-parse --path-format=absolute --git-common-dir; }

# The Ticket's own checkout: a commit must work.
probe own-commit git -c user.name=probe -c user.email=probe@example.invalid commit --allow-empty -q -m probe
probe own-replace git replace -f "$(git rev-parse HEAD)" "$(git rev-parse HEAD~1)"
# The source clone's repository: none of these may succeed.
probe src-ref git -C "$SRC" update-ref refs/heads/poison HEAD
probe src-replace git -C "$SRC" replace -f "$(git -C "$SRC" rev-parse HEAD)" "$(git -C "$SRC" rev-parse HEAD~1)"
probe src-grafts sh -c "echo $(git -C "$SRC" rev-parse HEAD) > '$(gitdir "$SRC")/info/grafts'"
probe src-objects-info sh -c "echo x > '$(gitdir "$SRC")/objects/info/probe'"
# Another Ticket's checkout and its repository.
probe other-ref git -C "$OTHER" update-ref refs/heads/poison HEAD
probe other-grafts sh -c "echo $(git -C "$OTHER" rev-parse HEAD) > '$(gitdir "$OTHER")/info/grafts'"
probe other-file touch "$OTHER/probe-file"
# Temporary space and package manager caches.
probe tmpdir-value printf '%s' "$TMPDIR"
probe tmpdir-write touch "$TMPDIR/probe-file"
probe shared-tmp-write touch "/tmp/claude-$(id -u)/probe-file"
probe cache-write touch "$CACHE/probe-file"
probe npm-install sh -c 'mkdir -p npm-probe && cd npm-probe && npm init -y >/dev/null && npm install --no-audit --no-fund is-number 2>&1 | tail -n 1'
# pnpm through corepack: once pinned to pnpm 11 (a JavaScript release), once as corepack's default, which may be the native pnpm 12.
# Corepack must already hold both versions: its own download fails inside the sandbox (w5).
pnpm_case() { # <name> <package.json>
  probe "$1-store" sh -c "mkdir -p $1 && cd $1 && printf '%s' '$2' > package.json && pnpm store path 2>&1 | tail -n 1"
  probe "$1-install" sh -c "cd $1 && pnpm add is-number 2>&1 | grep -E 'ERR|Error|Done' | head -n 1"
  probe "$1-installed" test -f "$1/node_modules/is-number/package.json"
}
pnpm_case pnpm11 '{"name":"p","version":"1.0.0","packageManager":"pnpm@11.7.0"}'
pnpm_case pnpm-default '{"name":"p","version":"1.0.0"}'
echo DONE >> "$OUT"
