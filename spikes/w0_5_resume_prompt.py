#!/usr/bin/env python3
"""W0 #5: --session-id then --resume with a changed --append-system-prompt-file.
T (test): both launches with --system-prompt-snapshot off -> expect new prompt (BRAVO-2) after resume.
C (control): both launches with snapshot default (on) -> expect old prompt (ALPHA-1) kept.
Also records relaunch latency (spawn -> init, spawn -> result)."""
import json, os, sys, threading
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from harness import Session, new_uuid
from common import BASE, workdir, umsg, is_type

Q = ("Quote the codename that your SYSTEM PROMPT states right now (ignore anything said earlier in this "
     "conversation). Reply with just the codename.")
out = {}

def launch(tag, step, sid, resume, codename, snapshot_off):
    d = workdir("5-resume-" + tag)
    pf = os.path.join(d, f"append-{step}.txt")
    with open(pf, "w") as f:
        f.write(f"Your codename is {codename}. If asked for your codename, answer exactly {codename}.\n")
    args = [*BASE, "--tools", "", ("--resume" if resume else "--session-id"), sid,
            "--append-system-prompt-file", pf]
    if snapshot_off:
        args += ["--system-prompt-snapshot", "off"]
    s = Session(f"5-{tag}-{step}", args, d, wall_timeout=120)
    s.send(umsg(Q, sid, new_uuid()))
    _, init = s.wait_for(is_type("system", "init"), 60)
    _, r = s.wait_for(is_type("result"), 90)
    s.close_stdin(); s.finish(30)
    return {"answer": r and r.get("result"), "init_s": init and init["_t"], "result_s": r and r["_t"],
            "session_id_in_init": init and init.get("session_id")}

def pair(tag, off):
    sid = new_uuid()
    a = launch(tag, 1, sid, False, "ALPHA-1", off)
    b = launch(tag, 2, sid, True, "BRAVO-2", off)
    out[tag] = {"sid": sid, "snapshot_off": off, "launch1": a, "launch2_resume": b}

ts = [threading.Thread(target=pair, args=("T", True)), threading.Thread(target=pair, args=("C", False))]
[t.start() for t in ts]; [t.join() for t in ts]
print(json.dumps(out, indent=1))
