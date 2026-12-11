#!/usr/bin/env python3
"""PreToolUse command hook: force Bash timeout to <= CAP ms via updatedInput. Logs what it saw to $HOOK_LOG."""
import json, os, sys, time

CAP = int(os.environ.get("HOOK_BASH_CAP_MS", "5000"))
ev = json.load(sys.stdin)
ti = dict(ev.get("tool_input") or {})
before = ti.get("timeout")
if ev.get("tool_name") == "Bash" and (before is None or before > CAP):
    ti["timeout"] = CAP
log = os.environ.get("HOOK_LOG")
if log:
    with open(log, "a") as f:
        f.write(json.dumps({"t": time.time(), "tool": ev.get("tool_name"), "timeout_before": before,
                            "timeout_after": ti.get("timeout"), "rib": ti.get("run_in_background")}) + "\n")
print(json.dumps({"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "allow",
                                         "updatedInput": ti}}))
