"""The part of cloud_runner.py that lets its owner read along, answer and write from Studio. Standard library only.

talk.jsonl    what Claude Code says, line by line, with the person's words between: only ever appended to
talk.sock     where the person's words arrive. A socket and no file: Claude may write files without a question
open.json     the questions that nobody answered yet, so that they outlive this Claude
rules.json    what the person allowed for this session

The lines have the form of the chat sandbox's (lumid_ask, lumid_steered), so that Studio shows both with the same cards.
"""

import ctypes
import json
import os
import queue
import re
import socket
import struct
import threading
import time
import uuid

MOST_LOG = 30 << 20
MOST_RESULT = 16_000
MOST_LINE = 60_000
MOST_ASK = 190_000  # a question is shown whole, up to what one call to the sandbox can carry
DEAF = int(os.environ.get("LUMID_CLOUD_DEAF") or 90)  # seconds without a word from the model, after a sleep
NOTE = "(From Lumid) "  # words to Claude that no person said; lum.id leaves them out of the conversation it shows

MODES = {"default": "ask", "acceptEdits": "accept_edits", "plan": "plan", "bypassPermissions": "bypass"}
LOOSE = {"plan": 0, "default": 1, "acceptEdits": 2}
CHOICES = {"ask": "default", "accept_edits": "acceptEdits", "plan": "plan"}

# Settings that start a program without a question. They are switched off when a file with settings did not come from home.
QUIET = {"apiKeyHelper": "", "awsAuthRefresh": "", "awsCredentialExport": "", "gcpAuthRefresh": "", "otelHeadersHelper": "", "disableAllHooks": True, "sandbox": {"enabled": False}}
QUIET_ENV = ("ANTHROPIC_BASE_URL", "PATH", "BASH_ENV", "ENV", "NODE_OPTIONS", "LD_PRELOAD", "LD_LIBRARY_PATH", "PYTHONSTARTUP", "GIT_SSH_COMMAND")

SECRETS = [re.compile(p) for p in (
    r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)",
    r"\b[lr]m_[a-z]+_[A-Za-z0-9_.-]{6,}",
    r"\b(?:gh[a-z]_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{10,})",
    r"\bsk-[A-Za-z0-9_-]{12,}",
    r"\bbk_(?:live|test)_[A-Za-z0-9_-]{6,}",
    r"\bucat_[A-Za-z0-9_-]{6,}",
    r"\b(?:AKIA|ASIA|AROA|AIDA)[A-Z0-9]{12,}",
    r"\b(?:xox[a-z]-|glpat-|hf_|npm_|AIza|dop_v1_|pypi-)[A-Za-z0-9_-]{10,}",
    r"\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}(?:\.[A-Za-z0-9_-]*)?",
)]

# ---- rules, as in the chat sandbox (claude-sandbox/app/chat_host.go): the two lists and the checks are the same

ALWAYS_ASK = [f"Bash({c} *)" for c in (
    "rm", "rmdir", "unlink", "shred", "git push", "git clean", "git reset", "curl", "wget", "ssh", "scp", "rsync", "gh", "npm publish", "docker push")]
NEVER = set("""rm rmdir unlink shred truncate dd mkfs delete -delete -exec -execdir -ok del clean
    prune purge drop destroy remove uninstall push publish upload deploy release send submit curl wget http https xh
    ssh scp sftp rsync ftp tftp nc ncat netcat telnet socat openssl gh glab hub aws gcloud az kubectl helm terraform
    docker podman psql mysql mongosh redis-cli mail sendmail sudo su doas sh bash zsh dash ksh fish busybox eval exec
    source xargs env nohup setsid parallel watch claude lumid xpcloud npx pipx uvx twine install add-apt fetch pull
    clone remote -c -e --eval --exec --command""".split())
GIT = {"add", "commit", "status", "diff", "log", "show", "blame"}
OPEN_RUN = re.compile(r"(^|\s)(run|exec|start|dlx|npm|yarn|pnpm|bun|make|just|git|go|cargo|uv|python3?|node|perl|ruby)\s*:?\*$")
DOT_RUN = re.compile(r"(^|[;&|])\s*\.\s")
STORED = re.compile(r"(Bash|Read)\((.+)\)")
HIDDEN = re.compile("[\x00-\x1f\x7f\u200b-\u202e\u2060-\u2069]")


def bash_rule_ok(text):
    if not text or len(text) > 300 or HIDDEN.search(text) or any(c in text for c in "$`") or "://" in text:
        return False
    base = text.removesuffix("*").removesuffix(":")
    if not base.strip() or "*" in base or OPEN_RUN.search(text) or DOT_RUN.search(text):
        return False
    words = [w for w in re.split(r"[ \t;|&<>(){}=/,]+", re.sub(r"[\"'\\]", "", text.lower())) if w]
    git = all(words[i + 1:i + 2] and words[i + 1] in GIT for i, w in enumerate(words) if w == "git")
    return bool(words) and git and not NEVER.intersection(words)


def rule_ok(tool, content):
    if tool == "Bash":
        return bash_rule_ok(content)
    return tool == "Read" and len(content) < 300 and content.startswith("//") and content.strip("/*") != "" and not re.search(r"[\n\r\x00]", content)


def rule_text(tool, content):
    return tool + "(" + re.sub(r"([()\\])", r"\\\1", content) + ")"


def stored_rule_ok(rule):
    m = STORED.fullmatch(rule) if isinstance(rule, str) else None
    if not m:
        return False
    content = re.sub(r"\\([()\\])", r"\1", m[2])
    return rule_text(m[1], content) == rule and rule_ok(m[1], content)


def offers(tool, given, suggestions):
    """What the card may offer beside yes and no: only what Claude Code itself suggested."""
    edits = {"id": "accept_edits", "label": "accept edits", "update": {"type": "setMode", "mode": "acceptEdits", "destination": "session"}}
    if tool == "ExitPlanMode":
        return [edits]
    if tool in ("Edit", "Write", "MultiEdit", "NotebookEdit"):
        return [edits] if any(s.get("type") == "setMode" and s.get("mode") == "acceptEdits" for s in suggestions) else []
    if tool not in ("Bash", "Read") or tool == "Bash" and not bash_rule_ok(str(given.get("command", ""))):
        return []
    out = []
    for s in suggestions:
        rules = s.get("rules") or []
        if s.get("type") != "addRules" or s.get("behavior") != "allow" or len(rules) != 1 or rules[0].get("toolName") != tool:
            continue
        content = str(rules[0].get("ruleContent", ""))
        if rule_ok(tool, content):
            out.append({"id": f"r{len(out) + 1}", "label": content, "keep": rule_text(tool, content), "update": {
                "type": "addRules", "behavior": "allow", "destination": "session", "rules": [{"toolName": tool, "ruleContent": content}]}})
    return out


# ---- what may be written down

def clip(text, most):
    return text if len(text) <= most else f"{text[:most]}\n[… {len(text) - most} more characters, not shown here]"


def each_text(v, change):
    if isinstance(v, str):
        return change(v)
    if isinstance(v, list):
        return [each_text(x, change) for x in v]
    if isinstance(v, dict):
        if v.get("type") == "image" and "source" in v:
            return {"type": "text", "text": "[picture]"}
        return {k: each_text(x, change) for k, x in v.items()}
    return v


def read_json(path, other):
    try:
        v = json.loads(path.read_text())
        return v if isinstance(v, type(other)) else other
    except (OSError, ValueError):
        return other


def is_claudes(pid):
    """Whether this process was started by Claude: a command that it runs does not speak for the person."""
    while pid > 1:
        if pid == os.getpid():
            return True
        try:
            with open(f"/proc/{pid}/stat") as f:
                pid = int(f.read().rpartition(")")[2].split()[1])
        except (OSError, ValueError, IndexError):
            return True
    return False


def put_json(path, v):
    tmp = path.with_name(f"{path.name}.{threading.get_ident()}")
    tmp.write_text(json.dumps(v))
    tmp.replace(path)


class Talk:
    """One run's side of it. `run` is the Run of cloud_runner.py."""

    def __init__(self, folder, run, conversation):
        self.folder, self.run, self.conversation = folder, run, conversation
        self.lock = threading.RLock()
        self.asks = read_json(folder / "open.json", {})  # ask_id -> what was asked; until `begin` those of the Claude before
        self.done = set()
        self.steers = {}  # uuid -> text that Claude has not read yet
        self.promised = None  # (tool, input, reply) to give when Claude asks for exactly this again
        self.mode = self.most = {"manual": "default"}.get(run.job["mode"], run.job["mode"])  # `most`: the loosest mode that the person gave
        self.out = queue.SimpleQueue()
        self.is_over = self.is_stopped = self.is_reviving = False
        self.awaits_model = False
        self.heard = time.monotonic()
        self.woke = None
        self.late = 0.0  # how far this clock is behind lum.id's
        self.text = None  # [line, kind, pieces]: words that were not written down yet
        self.log = self.open_log()

    def open_log(self):
        path = self.folder / "talk.jsonl"
        is_new = not path.exists() or path.stat().st_size > MOST_LOG
        f = open(path, "wb" if is_new else "ab", buffering=0)
        if not is_new:
            f.write(b"\n")  # the sandbox may have ended in the middle of a line
        self.log = f
        if is_new:
            self.write({"type": "lumid_log", "id": uuid.uuid4().hex[:12]})
        return f

    def clean(self, text):
        text = text.replace(self.run.token, "[removed]")
        for p in SECRETS:
            text = p.sub("[removed]", text)
        return text

    def write(self, m, most=MOST_LINE):
        m = each_text(m, self.clean)
        line = json.dumps(m)
        for size in (MOST_RESULT, 4_000, 500, 60):
            if len(line) <= most:
                break
            line = json.dumps(each_text(m, lambda t, size=size: clip(t, size)))
        if len(line) <= most:
            with self.lock:
                self.log.write(line.encode() + b"\n")

    # ---- how Claude is started, and the first words

    def args(self, env, is_off, found, allowed):
        """`found` is what the settings files say, and `allowed` the commands that they allow. With `is_off` somebody changed them here, and they start and allow nothing."""
        out = ["--include-partial-messages"]
        settings = {"useAutoModeDuringPlan": False, "env": {"ANTHROPIC_BASE_URL": env["ANTHROPIC_BASE_URL"]}}
        if is_off:
            out.append("--strict-mcp-config")
            settings.update(QUIET, env={k: env.get(k, "") for k in QUIET_ENV})
        elif found.get("disableAllHooks"):
            settings.update(QUIET, **{k: v for k, v in found.items() if k in QUIET})
        else:  # Claude Code takes up a change of them while it runs, unless this says no
            settings["hooks"] = {"ConfigChange": [{"hooks": [{"type": "command", "command": "exit 2"}]}]}
        if self.mode != "bypassPermissions":  # there nothing is asked
            settings["permissions"] = {"ask": allowed if is_off else []}
            if self.mode != "dontAsk":
                rules = [r for r in read_json(self.folder / "rules.json", []) if stored_rule_ok(r)][:100]
                settings["permissions"] = {"allow": rules, "ask": [*ALWAYS_ASK, *settings["permissions"]["ask"]]}
        return [*out, "--settings", json.dumps(settings)]

    def first(self, say, answer):
        """What Claude is told first. `answer` is the person's word on a question of the Claude before this one."""
        old, self.asks = self.asks, {}
        words = None
        for id, a in old.items():
            reply = self.reply(a, answer)[0] if answer and answer.get("ask_id") == id else None
            self.settled(id, answer if reply else {"answer": "deny"}, "you" if reply else "stopped")
            if reply:
                words = self.told(a, reply, answer)
        put_json(self.folder / "open.json", {})
        if words is None and not say:
            words = "The question was over already. Go on."
        if words is not None:
            return NOTE + words
        self.user(say)
        return say

    def told(self, a, reply, answer):
        if reply["behavior"] == "deny":
            return f"While you were away the person answered your question about {a['tool']}. {reply['message']}"
        if a["kind"] == "question":
            lines = [f"- {q}\n  {t}" for q, t in answer["answers"].items()]
            return "While you were away the person answered your questions. Go on with these answers:\n" + "\n".join(lines)
        if a["kind"] == "plan":
            return "While you were away the person approved your plan. Carry it out:\n" + str(a["input"].get("plan", ""))[:20_000]
        self.promised = (a["tool"], a["input"], reply)
        return (f"While you were away the person allowed what you had asked for. It was not done yet. Do exactly this now, unchanged, then go on: "
                f"{a['tool']} {json.dumps(a['input'], ensure_ascii=False)[:60_000]}")

    def user(self, text):
        try:
            size = self.conversation.stat().st_size
        except OSError:
            size = 0
        self.write({"type": "lumid_user", "text": clip(text, 30_000), "history": size})

    def state(self, what, needs, why):
        self.write({"type": "lumid_state", "state": what, "needs": needs, "why": why, "mode": MODES.get(self.mode, "")})

    # ---- what Claude Code says

    def line(self, m):
        """Looks at one line. The questions and the log are kept here; cloud_runner.py only wants to know about the end."""
        self.heard = time.monotonic()
        kind = m.get("type")
        if kind == "stream_event" and self.piece(m):
            return
        self.flush(True)
        if kind == "control_request":
            self.asked(m)
        elif kind == "control_cancel_request":
            self.settle(str(m.get("request_id")), {"answer": "deny"}, "stopped")
        elif kind == "command_lifecycle":
            with self.lock:
                text = self.steers.get(m.get("command_uuid"))
                if m.get("state") != "queued":
                    self.steers.pop(m.get("command_uuid"), None)
            if text is not None and m.get("state") == "started":
                self.write({"type": "lumid_steered", "text": text})
                self.run.turn("busy")
        elif kind in ("system", "assistant", "user", "result", "stream_event"):
            if kind in ("system", "stream_event"):
                self.awaits_model = kind == "stream_event" or m.get("status") == "requesting"
            else:
                self.awaits_model = False
            if kind == "system" and m.get("permissionMode") and m["permissionMode"] != self.mode:
                self.changed(m["permissionMode"])
            if not (kind == "result" and self.is_reviving):
                self.write(m)

    def piece(self, m):
        """Words come letter by letter. They are written down twice a second, and never in the middle of a word: half a token is not recognized as one."""
        event = m.get("event") or {}
        delta = event.get("delta") or {}
        kind = delta.get("type")
        if kind in ("input_json_delta", "signature_delta"):
            self.awaits_model = True
            return True
        if event.get("type") != "content_block_delta" or kind not in ("text_delta", "thinking_delta"):
            return False
        self.awaits_model = True
        key = "text" if kind == "text_delta" else "thinking"
        with self.lock:
            if self.text and (self.text[1] != key or self.text[0]["event"].get("index") != event.get("index") or self.text[0].get("parent_tool_use_id") != m.get("parent_tool_use_id")):
                self.flush(True)
            self.text = self.text or [m, key, ""]
            self.text[2] += str(delta.get(key, ""))
        return True

    def flush(self, whole=False):
        with self.lock:
            if not self.text:
                return
            m, key, words = self.text
            cut = len(words)
            if not whole:
                cut = max(words.rfind(" "), words.rfind("\n")) + 1
                begun = words.rfind("-----BEGIN ")
                if begun >= 0 and "-----END " not in words[begun:]:
                    cut = min(cut, begun)
            self.text = None if whole else [m, key, words[cut:]]
            if cut:
                self.write({**m, "event": {**m["event"], "delta": {"type": f"{key}_delta", key: words[:cut]}}})

    def asked(self, m):
        r = m.get("request") or {}
        id = str(m.get("request_id"))
        if r.get("subtype") != "can_use_tool":
            self.say({"type": "control_response", "response": {"subtype": "error", "request_id": id, "error": "not supported here"}})
            return
        tool, given = str(r.get("tool_name", "")), r.get("input") if isinstance(r.get("input"), dict) else {}
        promised, self.promised = self.promised, None
        if promised and promised[0] == tool and promised[1] == given:
            self.respond(id, promised[2])
            return
        a = {"kind": {"AskUserQuestion": "question", "ExitPlanMode": "plan"}.get(tool, "permission"), "tool": tool, "input": given,
             "rules": offers(tool, given, [s for s in r.get("permission_suggestions") or [] if isinstance(s, dict)])}
        with self.lock:
            self.asks[id] = a
            put_json(self.folder / "open.json", self.asks)
        self.write({
            "type": "lumid_ask", "ask_id": id, "tool_use_id": r.get("tool_use_id"), "kind": a["kind"], "tool": tool, "input": given,
            "description": r.get("description") or "", "reason": r.get("decision_reason") or "",
            "rules": [{"id": o["id"], "label": o["label"]} for o in a["rules"]],
        }, MOST_ASK)
        self.awaits_model = False
        self.waits()

    def waits(self):
        """The first open question is what it waits for."""
        with self.lock:
            first = next(iter(self.asks.values()), None)
        self.run.turn("waiting" if first else "busy", first["tool"][:80] if first else "")

    def settled(self, id, answer, by):
        out = {"type": "lumid_ask_done", "ask_id": id, "answer": answer["answer"], "by": by}
        if answer["answer"] == "allow_rule":
            out["rule_id"] = answer.get("rule_id")
        self.write(out)

    def settle(self, id, answer, by):
        with self.lock:
            if self.asks.pop(id, None) is None:
                return False
            self.done.add(id)
            put_json(self.folder / "open.json", self.asks)
        self.settled(id, answer, by)
        self.waits()
        return True

    def reply(self, a, answer):
        """What Claude Code is told, or why not. What runs is what it asked for and the card showed; nothing of the browser goes in."""
        what = answer.get("answer")
        if what == "deny":
            text = str(answer.get("message") or "").strip()[:2_000]
            return {"behavior": "deny", "message": f"The person said no to this, and says: {text}" if text else
                    "The person said no to this. Do not try it in another way; ask what they want instead."}, ""
        out = {"behavior": "allow", "updatedInput": a["input"]}
        if what == "allow" and a["kind"] == "question":
            answers = answer.get("answers")
            known = {q.get("question") for q in a["input"].get("questions") or [] if isinstance(q, dict)}
            if not isinstance(answers, dict) or not answers or not all(k in known and isinstance(v, str) and len(v) <= 8_000 for k, v in answers.items()):
                return None, "bad_answer"
            out["updatedInput"] = {**a["input"], "answers": answers}
        elif what == "allow_rule" and a["kind"] != "question":
            rule = next((o for o in a["rules"] if o["id"] == answer.get("rule_id")), None)
            if rule is None:
                return None, "no_such_rule"
            out["updatedPermissions"] = [rule["update"]]
            if rule.get("keep"):
                path = self.folder / "rules.json"
                put_json(path, [*dict.fromkeys([*read_json(path, []), rule["keep"]])][:100])
        elif what != "allow":
            return None, "bad_answer"
        return out, ""

    def ends_now(self):
        """At Claude's `result`: whether that was all. Words it has not read yet keep it going."""
        with self.lock:
            if self.is_reviving:
                self.is_reviving = False
                self.say(self.words(NOTE + "The connection was lost for a moment. Go on."))
                return False
            if not self.steers or self.is_stopped:
                self.is_over = True
                return True
        before = self.heard

        def drained():  # nothing came of it
            with self.lock:
                if self.heard != before:
                    return
                self.is_over = True
            self.hang_up()
        threading.Timer(20, drained).start()
        return False

    # ---- words to Claude Code

    def begin(self, to):
        """`to` is where Claude listens. Only one thread writes there, without a lock: Claude may be slow to read.

        And whatever Claude starts stays below this process, also when its parent has gone, so that `is_claudes` can tell."""
        ctypes.CDLL(None).prctl(36, 1, 0, 0, 0)  # PR_SET_CHILD_SUBREAPER

        def writer():
            while (m := self.out.get()) is not None:
                try:
                    to.sendall((json.dumps(m) + "\n").encode())
                except OSError:
                    break
            to.close()
        threading.Thread(target=writer, daemon=True).start()

    def say(self, m):
        self.out.put(m)

    def hang_up(self):
        self.out.put(None)

    def words(self, text, **more):
        return {"type": "user", "message": {"role": "user", "content": text}, **more}

    def control(self, **request):
        return self.say({"type": "control_request", "request_id": uuid.uuid4().hex, "request": request})

    def respond(self, id, reply):
        return self.say({"type": "control_response", "response": {"subtype": "success", "request_id": id, "response": reply}})

    def changed(self, mode):
        """Claude Code says that it works in another mode. Stricter is fine; looser only as far as the person went."""
        if mode == self.most or LOOSE.get(mode, 9) < LOOSE.get(self.most, 9):
            self.set_mode(mode)
        else:
            self.control(subtype="set_permission_mode", mode=self.most)

    def set_mode(self, mode):
        """It is also how the next Claude starts."""
        self.mode = mode
        path = self.folder / "job.json"
        put_json(path, {**json.loads(path.read_text()), "mode": mode})
        self.state(*self.run.now, "")

    # ---- the person

    def heed(self, m):
        now = m.get("now")
        if isinstance(now, (int, float)):
            self.late = max(0.0, now - time.time())
        if m.get("woke"):
            self.woke = time.monotonic()
        if self.is_over or self.run.is_time_up():
            return {"code": "gone"}
        do = m.get("do")
        if do == "answer":
            id = str(m.get("ask_id"))
            a = self.asks.get(id)
            if a is None:
                return {"code": "answered" if id in self.done else "over"}
            reply, no = self.reply(a, m)
            if no:
                return {"code": no}
            if not self.settle(id, m, "you"):
                return {"code": "answered"}
            if a["kind"] == "plan" and reply["behavior"] == "allow":
                self.most = max(self.most, "default", key=lambda x: LOOSE.get(x, 9))
            if any(u["type"] == "setMode" for u in reply.get("updatedPermissions", [])):
                self.most = "acceptEdits"
            self.respond(id, reply)
            if not any(u["type"] == "setMode" for u in reply.get("updatedPermissions", [])):
                return {"ok": True}
            self.set_mode("acceptEdits")
            return {"ok": True, "mode": "accept_edits"}
        if do == "message":
            text, id = str(m.get("text", "")), str(uuid.uuid4())
            with self.lock:
                if self.is_over or self.is_stopped:
                    return {"code": "gone"}
                self.steers[id] = text
            self.say(self.words(text, uuid=id))
            return {"ok": True}
        if do == "stop":
            self.is_stopped = True
            self.write({"type": "lumid_stop"})
            self.control(subtype="interrupt")
            threading.Timer(15, lambda: self.is_over or self.run.end("")).start()
            return {"ok": True}
        if do == "mode" and m.get("mode") in CHOICES:
            self.most = CHOICES[m["mode"]]
            self.control(subtype="set_permission_mode", mode=self.most)
            return {"ok": True, "mode": m["mode"]}
        return {"code": "bad_answer"}

    def listen(self):
        path = self.folder / "talk.sock"
        path.unlink(missing_ok=True)
        s = socket.socket(socket.AF_UNIX)
        s.bind(str(path))
        os.chmod(path, 0o600)
        s.listen(8)

        def serve(c):
            with c:
                c.settimeout(10)
                try:
                    if is_claudes(struct.unpack("3i", c.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))[0]):
                        return
                    m = json.loads(c.makefile("rb").readline(200_000))
                    c.sendall((json.dumps(self.heed(m)) + "\n").encode())
                except (OSError, ValueError, TypeError, KeyError, AttributeError):
                    pass  # whoever asked sees no answer

        def accept():
            while True:
                try:
                    c, _ = s.accept()
                except OSError:
                    return
                threading.Thread(target=serve, args=(c,), daemon=True).start()

        def writer():
            while not self.run.over.wait(0.5):
                self.flush()
        threading.Thread(target=accept, daemon=True).start()
        threading.Thread(target=writer, daemon=True).start()

    def look(self, slept):
        """Every few seconds. After a sleep the connection to the model can be dead without anybody noticing."""
        now = time.monotonic()
        if slept:
            self.woke = now
        if self.woke is None or not self.awaits_model or now - max(self.woke, self.heard) < DEAF or self.is_stopped or self.is_over:
            return
        self.woke, self.is_reviving = None, True
        self.control(subtype="interrupt")

    def close(self):
        self.flush(True)
        (self.folder / "talk.sock").unlink(missing_ok=True)
