#!/usr/bin/env python3
"""W0 #6: does SIGINT end the current turn and keep the session?
6a: SIGINT to the process mid-tool -> what is emitted, does the process exit? then --resume and ask a follow-up.
6b: stdin control_request {subtype:'interrupt'} mid-tool -> turn ends, process stays, next message works?"""
import json, os, sys, threading, time
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from harness import Session, new_uuid, is_result
from common import BASE, workdir, umsg, is_type, has_tool_use

CMD = "python3 -c \"import time; time.sleep(40); print('slept-40')\""
P = f"Use Bash once to run: {CMD}\n(timeout=60000, no run_in_background). Then reply with the raw output."
FOLLOW = "Reply with just the word PONG if you can read this, and say whether your previous Bash call finished."
out = {}

def run_a():
    sid = new_uuid(); d = workdir("6a-sigint")
    s = Session("6a-sigint", [*BASE, "--tools", "Bash", "--allowedTools", "Bash", "--session-id", sid], d, wall_timeout=120)
    s.send(umsg(P, sid, new_uuid()))
    s.wait_for(lambda m: m.get("type") == "system" and m.get("subtype") == "task_started", 60)
    time.sleep(2)
    s.sigint()
    i, r = s.wait_for(is_result, 20)
    time.sleep(3)
    alive = s.proc.poll() is None
    s.close_stdin(); code = s.finish(20)
    # resume in a new process
    s2 = Session("6a-sigint-resume", [*BASE, "--tools", "Bash", "--allowedTools", "Bash", "--resume", sid], d, wall_timeout=90)
    s2.send(umsg(FOLLOW, sid, new_uuid()))
    _, r2 = s2.wait_for(is_result, 60)
    s2.close_stdin(); s2.finish(20)
    out["6a"] = {"sid": sid, "result_after_sigint": r and {k: r.get(k) for k in ("subtype", "is_error", "result", "errors")},
                 "alive_3s_after_sigint": alive, "exit_code": code, "resume_answer": r2 and r2.get("result")}

def run_b():
    sid = new_uuid(); d = workdir("6b-ctl-interrupt")
    s = Session("6b-ctl-interrupt", [*BASE, "--tools", "Bash", "--allowedTools", "Bash", "--session-id", sid], d, wall_timeout=120)
    s.send(umsg(P, sid, new_uuid()))
    s.wait_for(lambda m: m.get("type") == "system" and m.get("subtype") == "task_started", 60)
    time.sleep(2)
    t_int = time.monotonic()
    s.send({"type": "control_request", "request_id": "req-int-1", "request": {"subtype": "interrupt"}})
    i, r = s.wait_for(is_result, 20)
    _, cr = s.wait_for(lambda m: m.get("type") == "control_response", 5)
    alive = s.proc.poll() is None
    s.send(umsg(FOLLOW, sid, new_uuid()))
    _, r2 = s.wait_for(is_result, 60, start=i + 1)
    s.close_stdin(); code = s.finish(20)
    out["6b"] = {"sid": sid, "result_after_interrupt": r and {k: r.get(k) for k in ("subtype", "is_error", "result", "errors")},
                 "control_response": cr and cr.get("response"), "alive_after": alive, "followup_same_process": r2 and r2.get("result"),
                 "exit_code": code}

ts = [threading.Thread(target=run_a), threading.Thread(target=run_b)]
[t.start() for t in ts]; [t.join() for t in ts]
print(json.dumps(out, indent=1, ensure_ascii=False))
