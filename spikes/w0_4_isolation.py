#!/usr/bin/env python3
"""W0 #4: what does system/init expose for each --strict-mcp-config / --setting-sources combination,
and does the user's global ~/.claude/CLAUDE.md / user hooks leak in?"""
import json, os, sys, threading
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from harness import Session, is_result, new_uuid

W0 = "/private/tmp/claude-501/s/319148608709/scratchpad/w0"
SPIKES = os.path.dirname(os.path.abspath(__file__))
MCP = json.dumps({"mcpServers": {"sa": {"type": "stdio", "command": "python3",
                                        "args": [os.path.join(SPIKES, "fake_mcp_sa.py")]}}})
PROMPT = ("Answer from your instructions only, no tools. Q1: what honorific/name should you use for the user? "
          "(<=3 words, or NONE). Q2: your instructions contain a rule banning Slack notifications; which date "
          "(YYYY-MM-DD) does it cite? (or NONE). Reply exactly 'Q1=<..>; Q2=<..>'.")

COMBOS = {
    "4a-baseline":        [],
    "4b-strict-default":  ["--strict-mcp-config", "--mcp-config", MCP],
    "4c-strict-sources-empty": ["--strict-mcp-config", "--mcp-config", MCP, "--setting-sources", ""],
    "4d-strict-sources-local": ["--strict-mcp-config", "--mcp-config", MCP, "--setting-sources", "local"],
}

results = {}

def run(name, extra):
    cwd = os.path.join(W0, name); os.makedirs(cwd, exist_ok=True)
    sid = new_uuid()
    args = ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
            "--include-hook-events", "--model", "haiku", "--permission-mode", "dontAsk",
            "--permission-prompts", "none", "--session-id", sid, *extra]
    s = Session(name, args, cwd, wall_timeout=150)
    s.user(PROMPT)
    s.wait_for(is_result, timeout=140)
    s.close_stdin()
    s.finish(30)
    results[name] = sid

threads = [threading.Thread(target=run, args=(n, e)) for n, e in COMBOS.items()]
for t in threads: t.start()
for t in threads: t.join()
print(json.dumps(results, indent=1))
