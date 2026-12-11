import os
W0 = "/private/tmp/claude-501/s/319148608709/scratchpad/w0"
SPIKES = os.path.dirname(os.path.abspath(__file__))

# Isolated base used by every spike except #4 (which compares the variants).
BASE = ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
        "--model", "haiku", "--permission-mode", "dontAsk", "--permission-prompts", "none",
        "--strict-mcp-config", "--setting-sources", ""]


def workdir(name):
    d = os.path.join(W0, name)
    os.makedirs(d, exist_ok=True)
    return d


def umsg(text, sid, uuid=None, **extra):
    m = {"type": "user", "message": {"role": "user", "content": text},
         "parent_tool_use_id": None, "session_id": sid}
    if uuid:
        m["uuid"] = uuid
    m.update(extra)
    return m


def is_type(t, sub=None):
    return lambda m: m.get("type") == t and (sub is None or m.get("subtype") == sub)


def has_tool_use(m):
    if m.get("type") != "assistant":
        return False
    return any(b.get("type") == "tool_use" for b in m.get("message", {}).get("content", []))
