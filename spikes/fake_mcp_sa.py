#!/usr/bin/env python3
"""Minimal stdio MCP server named "sa" with one tool `ping`, for W0 #4 (init mcp_servers == [sa])."""
import json, sys

TOOLS = [{"name": "ping", "description": "Returns pong.",
          "inputSchema": {"type": "object", "properties": {}}}]

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    req = json.loads(line)
    mid, method = req.get("id"), req.get("method")
    if mid is None:
        continue  # notification
    if method == "initialize":
        res = {"protocolVersion": req["params"].get("protocolVersion", "2025-06-18"),
               "capabilities": {"tools": {}}, "serverInfo": {"name": "sa", "version": "0.0.1"}}
    elif method == "tools/list":
        res = {"tools": TOOLS}
    elif method == "tools/call":
        res = {"content": [{"type": "text", "text": "pong"}]}
    else:
        sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": mid,
                                     "error": {"code": -32601, "message": "not found"}}) + "\n")
        sys.stdout.flush(); continue
    sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": mid, "result": res}) + "\n")
    sys.stdout.flush()
