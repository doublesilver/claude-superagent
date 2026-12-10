#!/usr/bin/env python3
"""W0 #2: does BASH_DEFAULT_TIMEOUT_MS=5000 apply, and does a PreToolUse hook's updatedInput rewrite Bash timeout?
Three sessions in parallel: control (nothing), env only, hook only (model asked to pass timeout 60000)."""
import json, os, sys, threading
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from harness import Session, new_uuid
from common import BASE, SPIKES, workdir, umsg, is_type

CMD = "python3 -c \"import time; time.sleep(15); print('slept-15')\""
P_NO_TIMEOUT = (f"Use the Bash tool exactly once to run: {CMD}\nDo NOT pass a timeout parameter and do NOT set "
                "run_in_background. When the tool returns, immediately reply with the tool's raw output text, "
                "call no other tools.")
P_TIMEOUT_60 = (f"Use the Bash tool exactly once to run: {CMD}\nPass timeout=60000 and do NOT set run_in_background. "
                "When the tool returns, immediately reply with the tool's raw output text, call no other tools.")

HOOK_LOG = os.path.join(SPIKES, "out", "2c-hook.log")
if os.path.exists(HOOK_LOG): os.remove(HOOK_LOG)
HOOK_SETTINGS = json.dumps({"hooks": {"PreToolUse": [{"matcher": "Bash", "hooks": [
    {"type": "command", "command": f"python3 {os.path.join(SPIKES, 'hooks', 'bash_timeout_cap.py')}"}]}]}})

RUNS = {
    "2a-control":  ([], {}, P_NO_TIMEOUT),
    "2b-env5000":  ([], {"BASH_DEFAULT_TIMEOUT_MS": "5000"}, P_NO_TIMEOUT),
    "2c-hook":     (["--settings", HOOK_SETTINGS, "--include-hook-events"], {"HOOK_LOG": HOOK_LOG}, P_TIMEOUT_60),
}
out = {}

def run(name, extra, env, prompt):
    sid = new_uuid()
    s = Session(name, [*BASE, "--tools", "Bash", "--allowedTools", "Bash", "--session-id", sid, *extra],
                workdir(name), extra_env=env, wall_timeout=150)
    s.send(umsg(prompt, sid, new_uuid()))
    s.wait_for(is_type("result"), 120)
    s.close_stdin(); s.finish(40)
    out[name] = sid

ts = [threading.Thread(target=run, args=(n, *v)) for n, v in RUNS.items()]
[t.start() for t in ts]; [t.join() for t in ts]
print(json.dumps(out, indent=1))
