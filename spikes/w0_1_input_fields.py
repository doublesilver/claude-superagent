#!/usr/bin/env python3
"""W0 #1: does raw CLI stream-json input accept uuid / priority / shouldQuery, and emit user_message_uuids?"""
import json, os, sys, time
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from harness import Session, new_uuid
from common import BASE, workdir, umsg, is_type, has_tool_use

sid = new_uuid()
U = {k: new_uuid() for k in "ABCDE"}
s = Session("1-input-fields", [*BASE, "--tools", "Bash", "--allowedTools", "Bash", "--session-id", sid],
            workdir("1-input-fields"), wall_timeout=240)
s.send(umsg("Use the Bash tool to run exactly `sleep 6; echo step-one` (foreground). After it finishes, reply "
            "with one line starting 'A-DONE' plus any extra words I ask for meanwhile.", sid, U["A"]))
i, _ = s.wait_for(has_tool_use, 90)
s.send(umsg("Additionally include the word BANANA in that reply.", sid, U["B"]))           # steer (no priority)
s.send(umsg("Reply only with the word CHERRY.", sid, U["C"], priority="later"))           # queue
i1, r1 = s.wait_for(is_type("result"), 90)
i2, r2 = s.wait_for(is_type("result"), 60, start=(i1 or 0) + 1)
# inject without waking
n_before = s.count()
s.send(umsg("Note for later: the code word is DELTA-42. Do not answer this note.", sid, U["D"], shouldQuery=False))
time.sleep(10)
woke = [m for m in s.msgs[n_before:] if m.get("type") in ("assistant", "result")]
s.send(umsg("What code word did my previous note give? Reply with just the word.", sid, U["E"]))
i3, r3 = s.wait_for(is_type("result"), 60, start=(i2 or 0) + 1)
s.close_stdin(); code = s.finish(30)
print(json.dumps({"session_id": sid, "uuids": U, "exit": code,
                  "r1": r1 and {"text": r1.get("result"), "uuids": r1.get("user_message_uuids")},
                  "r2": r2 and {"text": r2.get("result"), "uuids": r2.get("user_message_uuids")},
                  "woke_after_shouldQuery_false": len(woke),
                  "r3": r3 and {"text": r3.get("result"), "uuids": r3.get("user_message_uuids")}}, indent=1, ensure_ascii=False))
