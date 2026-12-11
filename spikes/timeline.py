#!/usr/bin/env python3
"""Compact timeline of a recorded stream-json file: tool_use input, tool_result text, task/system events, results."""
import json, sys

SKIP_SYS = {"init", "thinking_tokens"}
for path in sys.argv[1:]:
    print("=" * 10, path.rsplit("/", 1)[-1])
    for l in open(path):
        m = json.loads(l)
        t, ty, st = m.get("_t"), m.get("type"), m.get("subtype")
        if m.get("_harness"):
            print(t, "HARNESS", m["_harness"], m.get("code", "")); continue
        if m.get("_dir") == "in":
            if ty == "user":
                print(t, "IN user", {k: m[k] for k in ("priority", "shouldQuery") if k in m}, str(m["message"]["content"])[:70])
            else:
                print(t, "IN", ty, json.dumps(m.get("request"))[:120])
            continue
        if ty == "assistant":
            for b in m["message"].get("content", []):
                if b.get("type") == "tool_use":
                    print(t, "tool_use", b.get("name"), json.dumps(b.get("input"))[:220])
                elif b.get("type") == "text":
                    print(t, "text", b["text"][:160].replace("\n", " "))
        elif ty == "user":
            for b in (m.get("message", {}).get("content") or []):
                if isinstance(b, dict) and b.get("type") == "tool_result":
                    c = b.get("content")
                    if isinstance(c, list):
                        c = " ".join(x.get("text", "") for x in c if isinstance(x, dict))
                    print(t, "tool_result", ("ERR " if b.get("is_error") else "") + str(c)[:300].replace("\n", " | "))
            tur = m.get("tool_use_result")
            if isinstance(tur, dict) and ("backgroundTaskId" in tur or "interrupted" in tur):
                print(t, "  tool_use_result:", {k: tur.get(k) for k in ("backgroundTaskId", "interrupted", "backgroundedByUser", "assistantAutoBackgrounded") if k in tur})
        elif ty == "system" and st not in SKIP_SYS:
            d = {k: v for k, v in m.items() if k not in ("type", "subtype", "_t", "_dir", "uuid", "session_id", "written_at")}
            print(t, "system", st, json.dumps(d, ensure_ascii=False)[:300])
        elif ty == "result":
            print(t, "RESULT", st, "is_error", m.get("is_error"), "turns", m.get("num_turns"), "|", (m.get("result") or "")[:150].replace("\n", " "), "| errors", m.get("errors"))
        elif ty in ("control_response",):
            print(t, "control_response", json.dumps(m.get("response"))[:200])
        elif ty not in ("command_lifecycle", "stream_event", "rate_limit_event"):
            print(t, ty, st, json.dumps(m, ensure_ascii=False)[:200])
        elif ty == "rate_limit_event":
            print(t, "rate_limit_event", json.dumps(m.get("rate_limit_info"), ensure_ascii=False)[:250])
