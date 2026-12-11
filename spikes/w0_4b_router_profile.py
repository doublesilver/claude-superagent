#!/usr/bin/env python3
"""W0 #4 follow-up: the planned router/worker profile (--strict-mcp-config + --setting-sources "" + --tools + host MCP 'sa').
4e: router tools; 4f: same + --disable-slash-commands. The model must call mcp__sa__ping (proves allow rule works in dontAsk)."""
import json, os, sys, threading
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from harness import Session, new_uuid, is_result
from common import BASE, SPIKES, workdir, umsg

MCP = json.dumps({"mcpServers": {"sa": {"type": "stdio", "command": "python3",
                                        "args": [os.path.join(SPIKES, "fake_mcp_sa.py")]}}})
out = {}

def run(name, extra):
    sid = new_uuid()
    s = Session(name, [*BASE, "--mcp-config", MCP, "--tools", "Bash,Read,Skill",
                       "--allowedTools", "Bash,Read,Skill,mcp__sa__*", "--session-id", sid, *extra],
                workdir(name), wall_timeout=120)
    s.send(umsg("Call the mcp__sa__ping tool once, then reply with exactly its output.", sid, new_uuid()))
    _, r = s.wait_for(is_result, 100)
    s.close_stdin(); s.finish(20)
    out[name] = {"sid": sid, "result": r and r.get("result"), "denials": r and r.get("permission_denials")}

ts = [threading.Thread(target=run, args=("4e-router-profile", [])),
      threading.Thread(target=run, args=("4f-router-no-slash", ["--disable-slash-commands"]))]
[t.start() for t in ts]; [t.join() for t in ts]
print(json.dumps(out, indent=1))
