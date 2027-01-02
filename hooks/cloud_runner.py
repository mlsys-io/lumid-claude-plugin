"""Runs inside a cloud session's sandbox, as its ordinary user. Standard library only.

    python3 -I cloud_runner.py setup     puts the code, the conversation and Claude's memory in their places
    python3 -I cloud_runner.py run       lets Claude go on until it is done, has a question, or its time is up
    python3 -I cloud_runner.py stop      ends Claude, and waits until it has ended; `stop home` also keeps Studio from starting it again
    python3 -I cloud_runner.py again     makes it ready for another `run`, with everything as it was left
    python3 -I cloud_runner.py collect   writes what is to come home into out/, and prints what that is

Everything is in one folder, FOLDER: in/ is what came from home, job.json says what to do, token is the session's own
lum.id token (it can use Claude and nothing else), state.json is how it stands, out/ is what goes home. What Studio reads and
says while Claude works is in cloud_talk.py, which lies beside this file.

The code lies at the same paths as at home, so that the paths in the conversation are right. Home writes its own version of
this file over an older one before it uses it, so job.json can be from before sessions had more than one repository.
"""

import base64
import gzip
import hashlib
import importlib.util
import json
import os
import re
import shutil
import signal
import socket
import subprocess
import sys
import tarfile
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path

FOLDER = Path(os.environ.get("LUMID_CLOUD_FOLDER") or Path.home() / ".lumid-cloud")
NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9 _.-]{0,120}\.md")
SKIP = {".git", ".lumid-cloud", ".cache", ".npm", ".local", ".venv", "node_modules", "__pycache__"}
STOP_BEFORE = 120  # seconds: Claude ends before the sandbox pauses, so that it never pauses in the middle of a sentence


def job():
    return json.loads((FOLDER / "job.json").read_text())


def say(**state):
    tmp = FOLDER / f"state.{os.getpid()}.{threading.get_ident()}"
    tmp.write_text(json.dumps(state))
    tmp.replace(FOLDER / "state.json")


def state():
    try:
        return json.loads((FOLDER / "state.json").read_text())
    except (OSError, ValueError):
        return {}


def git(top, *args, env=None, check=True):
    who = ["-c", "user.name=Claude in the cloud", "-c", "user.email=cloud@lum.id"]
    r = subprocess.run(["git", "-C", top, *who, *args], capture_output=True, text=True, env={**os.environ, **(env or {})})
    if check and r.returncode:
        raise SystemExit(f"git {args[0]} failed: {r.stderr[-500:]}")
    return r.stdout.strip()


def repos(j):
    return j["repos"] if "repos" in j else [{k: j[k] for k in ("top", "branch", "head", "sent")}]


def nested(top, env=None):
    """Repositories that lie inside this one without belonging to it. They are not its files."""
    return [f for f in git(top, "ls-files", "--others", "--exclude-standard", "-z", env=env).split("\0") if f.endswith("/")]


def conversation(j):
    return Path.home() / ".claude/projects" / j["project"] / f"{j['conversation']}.jsonl"


def memories(j):
    """Claude Code keeps memory with the repository, and the conversation with the folder it was started in."""
    return Path.home() / ".claude/projects" / j["memory"] / "memory"


def unpack(i, r):
    top = Path(r["top"])
    bare = FOLDER / "code.git"
    shutil.rmtree(bare, ignore_errors=True)
    bare.mkdir()
    subprocess.run(["tar", "-xzf", FOLDER / f"in/code-{i}.tar.gz", "-C", bare], check=True)
    shutil.rmtree(top / ".git", ignore_errors=True)
    shutil.move(bare, top / ".git")
    git(top, "config", "core.bare", "false")
    # First everything as it was at home; then the branch goes back one step, and what was not committed there is not committed here.
    git(top, "update-ref", "--no-deref", "HEAD", r["sent"])
    git(top, "reset", "-q", "--hard", r["sent"])
    if r["branch"]:
        git(top, "symbolic-ref", "HEAD", f"refs/heads/{r['branch']}")
        git(top, "update-ref", f"refs/heads/{r['branch']}", r["head"])
    git(top, "reset", "-q", "--mixed", r["head"])


def workspace():
    """The files that came from a start folder that is no repository."""
    try:
        return {n: base64.b64decode(t) for n, t in json.loads((FOLDER / "in/workspace.json").read_text()).items() if n and not n.startswith("/") and ".." not in n.split("/")}
    except OSError:
        return {}


def setup():
    j = job()
    for i, r in enumerate(repos(j)):
        unpack(i, r)
    for name, data in workspace().items():
        path = Path(j["root"]) / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
    talk = conversation(j)
    talk.parent.mkdir(parents=True, exist_ok=True)
    with gzip.open(FOLDER / "in/conversation.gz") as f, open(talk, "wb") as t:
        shutil.copyfileobj(f, t)
    if talk.stat().st_size != j["size"] or digest(talk) != j["sha256"]:
        raise SystemExit("the conversation did not arrive whole")
    memory = memories(j)
    for name, text in json.loads((FOLDER / "in/memory.json").read_text()).items():
        if NAME.fullmatch(name):
            memory.mkdir(parents=True, exist_ok=True)
            (memory / name).write_bytes(base64.b64decode(text))
    say(state="ready")
    print("ready")


def digest(path, most=None):
    h, left = hashlib.sha256(), most
    with open(path, "rb") as f:
        while (left is None or left > 0) and (piece := f.read(1 << 20 if left is None else min(left, 1 << 20))):
            h.update(piece)
            left = None if left is None else left - len(piece)
    return h.hexdigest()


def talk_part():
    spec = importlib.util.spec_from_file_location("cloud_talk", Path(__file__).with_name("cloud_talk.py"))  # -I: this folder is not on the path
    part = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(part)
    return part


class Run:
    def __init__(self):
        self.job = job()
        self.token = (FOLDER / "token").read_text().strip()
        self.now = ("starting", "")
        self.why = ""
        self.told = threading.Event()
        self.over = threading.Event()
        self.lock = threading.Lock()
        self.talk = talk_part().Talk(FOLDER, self, conversation(self.job))

    def turn(self, what, needs=""):
        with self.lock:
            if self.now != (what, needs):
                self.now = (what, needs)
                say(state=what, needs=needs, why=self.why)
                self.talk.state(what, needs, self.why)
                self.told.set()

    def report(self):
        """Tells lum.id how it stands: at once when that changes, else every minute. False when lum.id says it is over."""
        what, needs = self.now
        req = urllib.request.Request(
            f"{self.job['lumid']}/api/v1/me/cloud-sessions/{self.job['id']}/state",
            json.dumps({"state": what, "needs": needs}).encode(),
            {"Content-Type": "application/json", "Authorization": f"Bearer {self.token}", "User-Agent": "lumid-cloud-runner"},
        )
        try:
            urllib.request.urlopen(req, timeout=20).read()
        except urllib.error.HTTPError as e:
            return e.code not in (401, 404)
        except OSError:
            pass  # lum.id was away for a moment; the next minute tells it
        return True

    def reporter(self):
        while not self.over.is_set():
            self.told.wait(60)
            self.told.clear()
            if not self.report():
                self.end("Lumid ended this session")
                return
            time.sleep(1)

    def is_time_up(self):
        return time.time() + self.talk.late > self.job["ends"] - STOP_BEFORE

    def clock(self):
        last = time.time()
        while not self.over.wait(5):
            if self.is_time_up():
                self.end("the time was up")
                return
            self.talk.look(time.time() - last > 30)
            self.bury()
            last = time.time()

    def bury(self):
        """What Claude's commands left behind belongs to this process (see Talk.begin), also when it has ended."""
        try:
            while (dead := os.waitid(os.P_ALL, 0, os.WEXITED | os.WNOHANG | os.WNOWAIT)) and dead.si_pid != self.claude.pid:
                os.waitpid(dead.si_pid, 0)
        except ChildProcessError:
            pass

    def end(self, why):
        self.why = self.why or why
        if self.claude.poll() is None:
            self.claude.terminate()
            try:
                self.claude.wait(20)
            except subprocess.TimeoutExpired:
                self.claude.kill()

    def go(self):
        j = self.job
        env = {
            **os.environ, "ANTHROPIC_BASE_URL": j["claude"], "ANTHROPIC_AUTH_TOKEN": self.token,
            "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1", "DISABLE_AUTOUPDATER": "1",
            "PATH": f"{Path.home()}/.lumid-cloud/claude/bin:{os.environ['PATH']}",
        }
        args = [j.get("exe") or "claude", "-p", "--verbose", "--resume", j["conversation"], "--input-format", "stream-json", "--output-format", "stream-json",
                "--permission-prompt-tool", "stdio", "--permission-mode", j["mode"], *(["--model", j["model"]] if j.get("model") else []), *self.talk.args(env)]
        errors = open(FOLDER / "claude.err", "wb")
        # Sockets, not pipes: a command that Claude runs can open a pipe under /proc/<pid>/fd, and then answer Claude's questions itself.
        to, its_in = socket.socketpair()
        its_out, out = socket.socketpair()
        self.claude = subprocess.Popen(args, cwd=j["root"], env=env, stdin=its_in, stdout=out, stderr=errors, start_new_session=True)
        its_in.close(), out.close()
        self.talk.begin(to)
        (FOLDER / "pid").write_text(str(os.getpid()))
        signal.signal(signal.SIGTERM, lambda *_: threading.Thread(target=self.end, args=("it was called home",)).start())
        self.turn("busy")
        reporter = threading.Thread(target=self.reporter, daemon=True)
        reporter.start()
        threading.Thread(target=self.clock, daemon=True).start()
        self.talk.say(self.talk.words(self.talk.first(j["say"], j.get("answer"))))
        self.talk.listen()
        result = None
        for line in its_out.makefile("rb"):
            try:
                m = json.loads(line)
            except ValueError:
                continue
            self.talk.line(m)  # a question is never answered here: only the person may, in Studio or at home
            if m.get("type") == "result":
                result = m
                if self.talk.ends_now():
                    break
        if result is not None:
            self.why = self.why or (f"an error, {str(result.get('result') or '')[:200]}" if result.get("is_error") and not self.talk.is_stopped else "")
            self.talk.hang_up()
            try:
                self.claude.wait(60)  # it writes the last of the conversation
            except subprocess.TimeoutExpired:
                self.end("")
        else:
            self.claude.wait()
            self.why = self.why or ("" if self.talk.is_stopped else "Claude stopped with an error")
        self.talk.close()
        self.turn("ended" if self.why else "idle")
        self.over.set()
        self.told.clear()
        self.report()
        (FOLDER / "pid").unlink(missing_ok=True)


def stop(home=False):
    if home:
        (FOLDER / "home").touch()
    try:
        pid = int((FOLDER / "pid").read_text())
        if b"cloud_runner" not in Path(f"/proc/{pid}/cmdline").read_bytes():
            raise ProcessLookupError
        os.kill(pid, signal.SIGTERM)
    except (OSError, ValueError):
        print("stopped")
        return
    for _ in range(90):
        if not (FOLDER / "pid").exists():
            print("stopped")
            return
        time.sleep(0.5)
    raise SystemExit("Claude did not stop")


def again():
    if not conversation(job()).is_file():
        raise SystemExit("the conversation is not there any more")
    (FOLDER / "pid").unlink(missing_ok=True)
    (FOLDER / "home").unlink(missing_ok=True)
    say(state="ready")
    print("ready")


def snapshot(top):
    """HEAD, and a commit with everything in the folder that git does not ignore. The same again when nothing changed in between."""
    (FOLDER / "index").unlink(missing_ok=True)
    index = {"GIT_INDEX_FILE": str(FOLDER / "index")}
    head = git(top, "rev-parse", "HEAD")
    git(top, "read-tree", head, env=index)
    git(top, "add", "-A", "--", ".", *(f":(exclude,literal){n.rstrip('/')}" for n in nested(top, index)), env=index)
    tree = git(top, "write-tree", env=index)
    if tree == git(top, "rev-parse", f"{head}^{{tree}}"):
        return head, tree, head
    when = git(top, "log", "-1", "--format=%ct +0000", head)
    return head, tree, git(top, "commit-tree", tree, "-p", head, "-m", "Not committed in the cloud", env={"GIT_AUTHOR_DATE": when, "GIT_COMMITTER_DATE": when})


def pack(i, r, out):
    """What changed in one repository since it left home."""
    top = r["top"]
    head, tree, work = snapshot(top)
    branch = git(top, "symbolic-ref", "-q", "--short", "HEAD", check=False)
    git(top, "update-ref", "refs/lumid/head", head)
    git(top, "update-ref", "refs/lumid/work", work)
    # Other branches that Claude made, unless what is on them comes home already.
    others = {}
    for line in git(top, "for-each-ref", "--format=%(objectname) %(refname:short)", "refs/heads").splitlines():
        sha, name = line.split(" ", 1)
        known = any(subprocess.run(["git", "-C", top, "merge-base", "--is-ancestor", sha, c]).returncode == 0 for c in (head, r["head"]))
        if name != branch and not known and len(others) < 20:
            others[name] = sha
            git(top, "update-ref", f"refs/lumid/other/{len(others) - 1}", sha)
    changed = tree != git(top, "rev-parse", f"{r['sent']}^{{tree}}") or head != r["head"] or bool(others)
    file = f"code-{i}.bundle" if changed else ""
    if changed:
        # git leaves a ref out of a bundle when the other side has its commit; home does the same.
        refs = [*(["refs/lumid/head"] if head != r["head"] else []), *(["refs/lumid/work"] if work != r["head"] else []), *(f"refs/lumid/other/{i}" for i in range(len(others)))]
        if refs:
            git(top, "bundle", "create", "-q", str(out / file), *refs, f"^{r['head']}")
        else:  # all that changed is that what was not committed at home is gone
            file = ""
    return {"head": head, "work": work, "branch": branch, "others": list(others), "changed": changed, "file": file}


def extras(j, out):
    """What Claude made outside the repositories that were sent: clones, and files in a start folder that is no repository."""
    tops = [os.path.realpath(r["top"]) for r in repos(j)]
    root = os.path.realpath(j["root"])
    is_loose = not any(root == t or root.startswith(t + "/") for t in tops)
    found, files = [], []
    places = {root, str(Path.home()), os.environ.get("TMPDIR") or "/tmp", *tops, *(os.path.dirname(t) for t in tops)}
    seen = set()
    for place in sorted(places):
        for at, dirs, names in os.walk(place):
            at = os.path.realpath(at)
            if at in seen:
                dirs[:] = []
                continue
            seen.add(at)
            if os.path.exists(f"{at}/.git") and at not in tops:
                if not (os.path.isfile(f"{at}/.git") and "/modules/" in Path(f"{at}/.git").read_text()):  # a submodule is no clone
                    found.append(at)
                dirs[:] = []
                continue
            dirs[:] = [d for d in dirs if d not in SKIP] if at.count("/") - place.count("/") < 6 else []
            if is_loose and (at == root or at.startswith(root + "/")) and not any(at == t or at.startswith(t + "/") for t in tops):
                files += [f"{at}/{n}" for n in names if os.path.isfile(f"{at}/{n}") and not os.path.islink(f"{at}/{n}")]
    made = []
    for n, at in enumerate(sorted(found)[:20]):
        one = {"what": "clone", "path": at, "remote": re.sub(r"://[^/@]*@", "://", git(at, "remote", "get-url", "origin", check=False)), "file": ""}
        try:
            _, _, work = snapshot(at)
            known = [f"^{r['head']}" for r in repos(j) if git(at, "cat-file", "-t", r["head"], check=False) == "commit"]
            own_branches = [] if os.path.isfile(f"{at}/.git") else ["--branches"]  # those of a worktree went with its repository
            but = [*own_branches, "--not", "--remotes", "--tags", "--not", *known]
            own = git(at, "rev-list", "--count", work, *but)
            if own != "0":
                git(at, "update-ref", "refs/lumid/work", work)
                one["file"] = f"clone-{n}.bundle"
                git(at, "bundle", "create", "-q", str(out / one["file"]), "refs/lumid/work", *but)
        except (SystemExit, OSError) as e:
            one["error"] = str(e)[-200:]
        made.append(one)
    sent = workspace()
    new = sorted(f for f in files if sent.get(os.path.relpath(f, root)) != Path(f).read_bytes())
    if new:
        with tarfile.open(out / "files.tar.gz", "w:gz") as t:
            for f in new:
                t.add(f, os.path.relpath(f, root))
        made.append({"what": "files", "path": root, "names": [os.path.relpath(f, root) for f in new[:20]], "count": len(new), "file": "files.tar.gz"})
    return made


def collect(whole=False):
    j = job()
    out, talk = FOLDER / "out", conversation(j)
    shutil.rmtree(out, ignore_errors=True)
    out.mkdir()
    size = talk.stat().st_size
    grown = not whole and size >= j["size"] and digest(talk, j["size"]) == j["sha256"]
    with open(talk, "rb") as f, gzip.open(out / "conversation.gz", "wb") as g:
        f.seek(j["size"] if grown else 0)
        shutil.copyfileobj(f, g)
    sent = {n: hashlib.sha256(base64.b64decode(t)).hexdigest() for n, t in json.loads((FOLDER / "in/memory.json").read_text()).items()}
    notes = {}
    memory = memories(j)
    for p in sorted(memory.glob("*.md")) if memory.is_dir() else []:
        if NAME.fullmatch(p.name) and p.is_file() and not p.is_symlink() and p.stat().st_size < 1 << 20:
            data = p.read_bytes()
            if hashlib.sha256(data).hexdigest() != sent.get(p.name):
                notes[p.name] = base64.b64encode(data).decode()
    (out / "memory.json").write_text(json.dumps(notes))
    code = []
    for i, r in enumerate(repos(j)):
        try:
            code.append(pack(i, r, out))
        except (SystemExit, OSError) as e:  # the others still go home
            code.append({"error": str(e)[-200:] or "unknown"})
    more = extras(j, out)
    files = {p.name: {"size": p.stat().st_size, "sha256": digest(p)} for p in out.iterdir()}
    print(json.dumps({"files": files, "grown": grown, "repos": code, "extras": more, "state": state()}))


if __name__ == "__main__":
    os.umask(0o077)
    what = sys.argv[1] if len(sys.argv) > 1 else ""
    if what == "run":
        Run().go()
    else:
        {"setup": setup, "stop": lambda: stop("home" in sys.argv[2:]), "again": again, "collect": lambda: collect("whole" in sys.argv[2:])}[what]()
