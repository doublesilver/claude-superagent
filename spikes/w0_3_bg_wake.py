#!/usr/bin/env python3
"""W0 #3: with stdin OPEN and the session idle, does a finished background command emit task_notification and
start a new turn? Also: does the stdin control_request {subtype:'stop_task'} stop a single background task?
3b (router profile): CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1 -> timed-out command is stopped, not backgrounded?"""
import json, os, sys, threading, time
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from harness import Session, new_uuid
from common import BASE, workdir, umsg, is_type

CMD12 = "python3 -c \"import time; time.sleep(12); print('slept-12')\""
CMD90 = "python3 -c \"import time; time.sleep(90); print('slept-90')\""
out = {}

def run_a():
    sid = new_uuid()
    s = Session("3a-bg-wake-open-stdin", [*BASE, "--tools", "Bash", "--allowedTools", "Bash", "--session-id", sid],
                workdir("3a-bg-wake"), extra_env={"BASH_DEFAULT_TIMEOUT_MS": "5000"}, wall_timeout=220)
    s.send(umsg(f"Use Bash once to run: {CMD12}\n(no timeout param, no run_in_background). If it gets moved to the "
                "background, reply just 'WAITING' and end your turn WITHOUT calling any tool (do not read the output "
                "file, do not sleep). Later, when you are notified it completed, reply just 'BG-DONE'.", sid, new_uuid()))
    i1, r1 = s.wait_for(is_type("result"), 90)
    i2, r2 = s.wait_for(is_type("result"), 60, start=i1 + 1)       # stdin still open, no input from us
    # stop_task: start a 90s background command, then stop it via control request
    s.send(umsg(f"Use Bash once with run_in_background=true to run: {CMD90}\nThen reply just 'STARTED' and end your "
                "turn. If later told it stopped, reply just 'NOTED'.", sid, new_uuid()))
    i3, r3 = s.wait_for(is_type("result"), 60, start=i2 + 1)
    _, ts = s.wait_for(lambda m: m.get("type") == "system" and m.get("subtype") == "task_started"
                       and "slept-90" not in "" and "90" in json.dumps(m), 5, start=i2 + 1)
    task_id = ts and ts.get("task_id")
    s.send({"type": "control_request", "request_id": "req-stop-1", "request": {"subtype": "stop_task", "task_id": task_id}})
    s.wait_for(lambda m: m.get("type") == "control_response", 20, start=i3 + 1)
    i4, r4 = s.wait_for(is_type("result"), 40, start=i3 + 1)       # does a stop wake a turn?
    s.close_stdin(); s.finish(30)
    out["3a"] = {"sid": sid, "stopped_task": task_id}

def run_b():
    sid = new_uuid()
    s = Session("3b-router-no-bg", [*BASE, "--tools", "Bash", "--allowedTools", "Bash", "--session-id", sid],
                workdir("3b-router"), extra_env={"BASH_DEFAULT_TIMEOUT_MS": "5000",
                                                 "CLAUDE_CODE_DISABLE_BACKGROUND_TASKS": "1"}, wall_timeout=120)
    s.send(umsg(f"Use Bash once to run: {CMD12}\n(no timeout param). Then reply with the raw tool output, no other tools.",
                sid, new_uuid()))
    s.wait_for(is_type("result"), 90)
    s.close_stdin(); s.finish(30)
    out["3b"] = {"sid": sid}

ts = [threading.Thread(target=run_a), threading.Thread(target=run_b)]
[t.start() for t in ts]; [t.join() for t in ts]
print(json.dumps(out, indent=1))
