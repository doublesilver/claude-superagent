#!/usr/bin/env python3
"""Summarize system/init + hook events + result text of recorded stream-json files (no values of settings printed)."""
import json, sys

BUILTIN_HINT = lambda t: not t.startswith("mcp__")

for path in sys.argv[1:]:
    msgs = [json.loads(l) for l in open(path)]
    init = next((m for m in msgs if m.get("type") == "system" and m.get("subtype") == "init"), None)
    print("=" * 10, path.rsplit("/", 1)[-1])
    if not init:
        print("no init"); continue
    tools = init.get("tools", [])
    mcp_tools = [t for t in tools if t.startswith("mcp__")]
    servers = sorted({t.split("__")[1] for t in mcp_tools})
    print("init keys:", sorted(init.keys()))
    print("mcp_servers:", [(s.get("name"), s.get("status")) for s in init.get("mcp_servers", [])])
    print("tools total:", len(tools), "| builtin:", len(tools) - len(mcp_tools), "| mcp:", len(mcp_tools),
          "| mcp servers via tools:", servers)
    print("builtin tools:", [t for t in tools if BUILTIN_HINT(t)])
    print("plugins:", [p.get("name") if isinstance(p, dict) else p for p in init.get("plugins", [])])
    sk = init.get("skills", [])
    print("skills:", len(sk), sk[:8])
    print("slash_commands:", len(init.get("slash_commands", [])))
    print("agents:", len(init.get("agents", []) or []), (init.get("agents") or [])[:6])
    print("apiKeySource:", init.get("apiKeySource"), "| model:", init.get("model"),
          "| permissionMode:", init.get("permissionMode"), "| cwd:", init.get("cwd"),
          "| output_style:", init.get("output_style"), "| version:", init.get("claude_code_version"))
    hooks = [m for m in msgs if m.get("type") == "system" and str(m.get("subtype", "")).startswith("hook")]
    names = {}
    for h in hooks:
        k = (h.get("subtype"), h.get("hook_event") or h.get("hook_event_name"), h.get("hook_name"))
        names[k] = names.get(k, 0) + 1
    print("hook system msgs:", len(hooks), list(names.items())[:12])
    other_sys = sorted({m.get("subtype") for m in msgs if m.get("type") == "system"})
    print("system subtypes:", other_sys)
    res = next((m for m in msgs if m.get("type") == "result"), None)
    if res:
        print("result:", res.get("subtype"), "is_error", res.get("is_error"), "| text:", (res.get("result") or "")[:200].replace("\n", " "))
        u = res.get("usage", {})
        print("usage: in", u.get("input_tokens"), "cache_create", u.get("cache_creation_input_tokens"),
              "cache_read", u.get("cache_read_input_tokens"), "out", u.get("output_tokens"),
              "| cost", res.get("total_cost_usd"), "| user_message_uuids" in res and res.get("user_message_uuids"))
