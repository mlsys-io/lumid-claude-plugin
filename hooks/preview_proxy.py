"""Runs as root inside a preview sandbox, in front of the person's app. Standard library only.

A port of a sandbox is open to anybody who knows the sandbox's name. So this is the only open port: it lets a request through
only with the preview's key, and the app itself must listen on 127.0.0.1. Every half second it looks at what listens in the
sandbox, and when the app has opened a port to the outside it stops the app at once.

    python3 -I preview_proxy.py <folder> <own port> <app port> <app user>

<folder>/key holds the key and is deleted when read. <folder>/state says how it stands: "waiting", "ready" or "exposed <port>".
"""

import asyncio
import hmac
import os
import pwd
import re
import signal
import sys

FOLDER, PORT, APP, USER = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), sys.argv[4]
UID = pwd.getpwnam(USER).pw_uid
COOKIE = "__Host-lumid_preview"
OPEN = "/__lumid/open"
HEAD_MOST = 64 * 1024
SAFE = "Cache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nX-Robots-Tag: noindex\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n"
# The key stands after the #, which a browser never sends: it is in no address that a server or another site gets to see.
PAGE = b"""<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Private preview</title>
<body style="font:16px/1.5 system-ui;max-width:32rem;margin:15vh auto;padding:0 16px"><p id="t">This preview is private. Open it with the link in Lumid Studio, or the one in your terminal.</p>
<script>
const key = location.hash.slice(1)
if (location.pathname === '/__lumid/open' && key) {
  history.replaceState(null, '', location.pathname)
  fetch('/__lumid/open', { method: 'POST', body: key }).then(r => {
    if (r.ok) location.replace('/')
    else document.getElementById('t').textContent = 'This link is for another preview, or an old one. Take the newest link.'
  })
}
</script>"""


def say(text):
    with open(f"{FOLDER}/state.new", "w") as f:
        f.write(text)
    os.replace(f"{FOLDER}/state.new", f"{FOLDER}/state")


def listening():
    """(port, is it open to the outside) of every listening TCP socket, IPv4 and IPv6."""
    found = set()
    for name in ("tcp", "tcp6"):
        try:
            with open(f"/proc/net/{name}") as f:
                rows = f.read().split("\n")[1:]
        except FileNotFoundError:
            continue
        for row in rows:
            cols = row.split()
            if len(cols) < 4 or cols[3] != "0A":
                continue
            addr, port = cols[1].split(":")
            local = addr[-2:] == "7F" and (len(addr) == 8 or addr.startswith("0000000000000000FFFF0000")) or addr == "0" * 24 + "01000000"
            found.add((int(port, 16), not local))
    return found


def stop_app():
    for pid in filter(str.isdigit, os.listdir("/proc")):
        try:
            if os.stat(f"/proc/{pid}").st_uid == UID:
                os.kill(int(pid), signal.SIGKILL)
        except (FileNotFoundError, ProcessLookupError):
            pass


async def watch(known):
    ready = False
    while True:
        now = listening()
        out = sorted(p for p, is_open in now if is_open and p not in known and p != PORT)
        if out:
            say(f"exposed {out[0]}")
            while True:  # for good: a supervisor must not bring it back
                stop_app()
                await asyncio.sleep(0.2)
        if not ready and (APP, False) in now:
            ready = True
            say("ready")
        await asyncio.sleep(0.5)


async def pipe(reader, writer):
    try:
        while data := await reader.read(65536):
            writer.write(data)
            await writer.drain()
    except (ConnectionError, asyncio.IncompleteReadError):
        pass
    finally:
        try:
            writer.write_eof()
        except (OSError, RuntimeError):
            pass


async def answer(writer, status, body=b"", extra=""):
    writer.write(f"HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {len(body)}\r\n{extra}{SAFE}\r\n".encode() + body)
    await writer.drain()


async def dial():
    for host in ("127.0.0.1", "::1"):
        try:
            return await asyncio.open_connection(host, APP, limit=HEAD_MOST)
        except OSError:
            continue
    return None


async def serve(key, reader, writer):
    head = (await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), 30)).decode("latin-1")
    first, *lines = head[:-4].split("\r\n")
    method, target, _ = first.split(" ", 2)
    headers = [(n.strip(), v.strip()) for n, _, v in (line.partition(":") for line in lines)]
    get = lambda name: next((v for n, v in headers if n.lower() == name), "")
    path = target.split("?")[0]
    if path == OPEN:
        if method == "POST":
            size = int(get("content-length") or 0)
            given = await asyncio.wait_for(reader.readexactly(size), 10) if 0 < size <= 200 else b""
            if hmac.compare_digest(given, key):
                return await answer(writer, "204 No Content", extra=f"Set-Cookie: {COOKIE}={key.decode()}; Path=/; Secure; HttpOnly; SameSite=Strict\r\n")
            return await answer(writer, "403 Forbidden")
        return await answer(writer, "200 OK", PAGE)
    cookies = [c.strip() for n, v in headers if n.lower() == "cookie" for c in v.split(";") if c.strip()]
    ours = [c.split("=", 1)[1].encode("latin-1") for c in cookies if c.startswith(COOKIE + "=")]
    if not any([hmac.compare_digest(c, key) for c in ours]):
        return await answer(writer, "403 Forbidden", PAGE)

    app = await dial()
    if app is None:
        return await answer(writer, "502 Bad Gateway", b"<p>The app does not answer yet. Reload in a moment.")
    app_reader, app_writer = app
    upgrade = get("upgrade")
    drop = {"host", "cookie", "connection", "keep-alive", "proxy-connection", "x-forwarded-host", "x-forwarded-proto"}
    # The app sees itself at localhost, as on the person's machine, and never sees the key.
    send = [f"Host: localhost:{APP}", f"X-Forwarded-Host: {get('host')}", "X-Forwarded-Proto: https", f"Connection: {'Upgrade' if upgrade else 'close'}"]
    send += [f"{n}: {v}" for n, v in headers if n.lower() not in drop]
    rest = [c for c in cookies if not c.startswith(COOKIE + "=")]
    if rest:
        send.append("Cookie: " + "; ".join(rest))
    app_writer.write(("\r\n".join([first, *send]) + "\r\n\r\n").encode("latin-1"))
    up = asyncio.create_task(pipe(reader, app_writer))
    try:
        while True:
            head = (await app_reader.readuntil(b"\r\n\r\n")).decode("latin-1")
            status, *lines = head[:-4].split("\r\n")
            code = status.split(" ")[1]
            if code == "101" or code[0] != "1":
                break
            writer.write(head.encode("latin-1"))
        if code != "101":  # one request for each connection, so nobody rides on another's
            lines = [line for line in lines if line.partition(":")[0].strip().lower() not in ("connection", "keep-alive")] + ["Connection: close"]
        lines = [re.sub(rf"(?i)^(location:\s*)https?://(?:localhost|127\.0\.0\.1|\[::1\]):{APP}(?=/|$)", r"\1", line) for line in lines]
        writer.write(("\r\n".join([status, *lines]) + "\r\n\r\n").encode("latin-1"))
        await pipe(app_reader, writer)
    finally:
        up.cancel()
        app_writer.close()


async def main():
    if os.getuid() != 0 or not os.environ.get("SBX_SANDBOX_ID"):
        raise SystemExit("this stops every program of a user, so it runs only inside a sandbox")
    with open(f"{FOLDER}/key", "rb") as f:
        key = f.read().strip()
    os.remove(f"{FOLDER}/key")
    if len(key) < 32:
        raise SystemExit("no key")

    async def client(reader, writer):
        try:
            await serve(key, reader, writer)
        except (OSError, ValueError, IndexError, asyncio.TimeoutError, asyncio.IncompleteReadError, asyncio.LimitOverrunError):
            pass
        finally:
            writer.close()

    known = {p for p, is_open in listening() if is_open}  # what the sandbox itself needs; the app has not started
    server = await asyncio.start_server(client, "0.0.0.0", PORT, limit=HEAD_MOST)
    say("waiting")
    async with server:
        await watch(known)


asyncio.run(main())
