#!/usr/bin/env python3
"""W0 spike harness: drive `claude -p` in stream-json mode and record every stdout line.

Usage (as a library):
    from harness import Session
    s = Session(name, args, cwd)
    s.send({...}); s.wait_for(lambda m: m.get('type') == 'result'); s.sigint(); s.close()

Every stdout line is written to spikes/out/<name>.jsonl with a monotonic timestamp prefix
field "_t" (seconds since spawn) and "_dir" ("out" or "in" for what we sent).
ANTHROPIC_API_KEY / GH_TOKEN / GITHUB_TOKEN are always removed from the child env.
"""
import json, os, signal, subprocess, sys, threading, time, uuid

OUT_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "out")
os.makedirs(OUT_DIR, exist_ok=True)
STRIP_ENV = ("ANTHROPIC_API_KEY", "GH_TOKEN", "GITHUB_TOKEN")


def child_env(extra=None):
    env = {k: v for k, v in os.environ.items() if k not in STRIP_ENV}
    if extra:
        env.update(extra)
    return env


class Session:
    def __init__(self, name, args, cwd, extra_env=None, wall_timeout=180):
        self.name = name
        self.t0 = time.monotonic()
        self.msgs = []
        self.lock = threading.Condition()
        self.log = open(os.path.join(OUT_DIR, f"{name}.jsonl"), "w")
        self.stderr_log = open(os.path.join(OUT_DIR, f"{name}.stderr.txt"), "w")
        self.proc = subprocess.Popen(
            ["claude", *args], cwd=cwd, env=child_env(extra_env),
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=self.stderr_log,
            text=True, bufsize=1,
        )
        self.reader = threading.Thread(target=self._read, daemon=True)
        self.reader.start()
        self.killer = threading.Timer(wall_timeout, self._kill)
        self.killer.daemon = True
        self.killer.start()

    def _now(self):
        return round(time.monotonic() - self.t0, 3)

    def _kill(self):
        if self.proc.poll() is None:
            self._note({"_harness": "wall timeout, SIGKILL"})
            self.proc.kill()

    def _note(self, obj):
        obj = dict(obj, _t=self._now())
        self.log.write(json.dumps(obj, ensure_ascii=False) + "\n"); self.log.flush()

    def _read(self):
        for line in self.proc.stdout:
            line = line.rstrip("\n")
            if not line:
                continue
            try:
                m = json.loads(line)
            except Exception:
                m = {"_raw": line}
            m["_t"] = self._now(); m["_dir"] = "out"
            self.log.write(json.dumps(m, ensure_ascii=False) + "\n"); self.log.flush()
            with self.lock:
                self.msgs.append(m)
                self.lock.notify_all()
        with self.lock:
            self.msgs.append({"_eof": True, "_t": self._now()})
            self.lock.notify_all()

    def send(self, obj):
        rec = dict(obj, _t=self._now(), _dir="in")
        self.log.write(json.dumps(rec, ensure_ascii=False) + "\n"); self.log.flush()
        self.proc.stdin.write(json.dumps(obj) + "\n"); self.proc.stdin.flush()

    def user(self, text, **extra):
        msg = {"type": "user", "message": {"role": "user", "content": text}}
        msg.update(extra)
        self.send(msg)
        return msg

    def wait_for(self, pred, timeout=120, start=0):
        """Wait until a message at index >= start satisfies pred. Returns (index, msg) or (None, None)."""
        deadline = time.monotonic() + timeout
        i = start
        with self.lock:
            while True:
                while i < len(self.msgs):
                    m = self.msgs[i]
                    if m.get("_eof"):
                        return None, m
                    if pred(m):
                        return i, m
                    i += 1
                rem = deadline - time.monotonic()
                if rem <= 0:
                    return None, None
                self.lock.wait(rem)

    def count(self):
        with self.lock:
            return len(self.msgs)

    def sigint(self):
        self._note({"_harness": "SIGINT"}); self.proc.send_signal(signal.SIGINT)

    def sigterm(self):
        self._note({"_harness": "SIGTERM"}); self.proc.send_signal(signal.SIGTERM)

    def close_stdin(self):
        self._note({"_harness": "close stdin"})
        try:
            self.proc.stdin.close()
        except Exception:
            pass

    def finish(self, timeout=60):
        try:
            self.proc.wait(timeout)
        except subprocess.TimeoutExpired:
            self._kill(); self.proc.wait()
        self.killer.cancel()
        self.reader.join(5)
        self._note({"_harness": "exit", "code": self.proc.returncode})
        self.log.close(); self.stderr_log.close()
        return self.proc.returncode


def is_result(m):
    return m.get("type") == "result"


def new_uuid():
    return str(uuid.uuid4())
