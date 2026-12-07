#!/usr/bin/env python3
"""
claude-bridge — a local HTTP front end for `claude -p --dangerously-skip-permissions`.

Design notes (all verified against Claude Code 2.1.217):

  * Transport is `--input-format stream-json --output-format stream-json --verbose`,
    NOT a bare `claude -p <prompt>`. This buys three things at once:
      - images as inline base64 content blocks (no temp files, no Read tool round trip),
      - structured output (result / cost / session_id / tool calls),
      - a *persistent* process you can write additional user turns into over time.
  * A session is a long-lived child process. Writing another JSON line to its stdin
    is the real equivalent of "sending key presses to the agent" — see /session/{id}/message.
  * If a session's process is gone (idle-reaped, crashed, server restarted), the next
    turn transparently cold-starts a new process with `--resume <session_id>`, which
    preserves the conversation and keeps the same id.

SECURITY: this runs Claude with permission checks disabled, so anything that can reach
this port can run arbitrary code as you. It binds 127.0.0.1 only and requires a bearer
token (auto-generated at ~/.config/claude-bridge/token). Do not remove either.
"""

from __future__ import annotations

import asyncio
import base64
import http.client
import json
import os
import re
import secrets
import shutil
import tempfile
import time
import urllib.error
import urllib.request
import uuid
from collections import deque
from contextlib import asynccontextmanager, suppress
from pathlib import Path
from typing import Any, Literal

from fastapi import Depends, FastAPI, File, Form, HTTPException, Request, Response, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import HTMLResponse, JSONResponse, StreamingResponse
from pydantic import BaseModel, Field

# ---------------------------------------------------------------- configuration

VAULT = Path(os.environ.get("CLAUDE_BRIDGE_CWD", Path.cwd()))
HOST = os.environ.get("CLAUDE_BRIDGE_HOST", "127.0.0.1")
PORT = int(os.environ.get("CLAUDE_BRIDGE_PORT", "8765"))
CLAUDE_BIN = os.environ.get("CLAUDE_BRIDGE_BIN", shutil.which("claude") or "claude")
DEFAULT_TIMEOUT = float(os.environ.get("CLAUDE_BRIDGE_TIMEOUT", "600"))
IDLE_TTL = float(os.environ.get("CLAUDE_BRIDGE_IDLE_TTL", "1800"))  # reap idle procs after 30m
MAX_SESSIONS = int(os.environ.get("CLAUDE_BRIDGE_MAX_SESSIONS", "8"))
# --dangerously-skip-permissions silences *permission* prompts, but a tool that asks
# the user a question still has nobody to ask and will hang the turn until timeout.
BLOCKED_TOOLS = os.environ.get("CLAUDE_BRIDGE_BLOCKED_TOOLS", "AskUserQuestion").split(",")
STREAM_LIMIT = 32 * 1024 * 1024  # a single stream-json line can be large (tool results)

TOKEN_FILE = Path(os.environ.get("XDG_CONFIG_HOME", Path.home() / ".config")) / "claude-bridge/token"

# Browser origins allowed to talk to us. Obsidian desktop renders at app://obsidian.md,
# Obsidian iOS at capacitor://localhost (Android would be http://localhost). Add more
# with CLAUDE_BRIDGE_ORIGINS=a,b. Keeping this an allowlist (not "*") means a random
# web page cannot preflight an Authorization header at us.
ALLOWED_ORIGINS = ["app://obsidian.md", "capacitor://localhost", f"http://{HOST}:{PORT}"] + [
    o.strip() for o in os.environ.get("CLAUDE_BRIDGE_ORIGINS", "").split(",") if o.strip()
]
# CLAUDE_BRIDGE_LOG_ORIGINS=1 prints method/path/status/origin per request. It is the
# only window into what a mobile WebView actually sends (no devtools on iOS).
LOG_ORIGINS = os.environ.get("CLAUDE_BRIDGE_LOG_ORIGINS", "") not in ("", "0", "false")
# CLAUDE_BRIDGE_LOG_QUERIES=1 (default: same as LOG_ORIGINS) prints one line per /query turn:
# model, tools, session, image sizes, prompt head, then the result head. When a client with
# no console (an iPad) gets a puzzling answer, this shows exactly what it sent and got.
LOG_QUERIES = os.environ.get("CLAUDE_BRIDGE_LOG_QUERIES", "1" if LOG_ORIGINS else "") not in ("", "0", "false")


def load_token() -> str:
    if tok := os.environ.get("CLAUDE_BRIDGE_TOKEN"):
        return tok.strip()
    if TOKEN_FILE.exists():
        if tok := TOKEN_FILE.read_text().strip():
            return tok
    TOKEN_FILE.parent.mkdir(parents=True, exist_ok=True)
    tok = secrets.token_urlsafe(32)
    TOKEN_FILE.write_text(tok + "\n")
    TOKEN_FILE.chmod(0o600)
    return tok


TOKEN = load_token()

# Chat-only client tokens, one "name token" per line. They work on the OpenAI/Anthropic
# chat shims and /v1/models only, and never with an -agent model — so an app that stores
# its key in plain text (Kodi) can't reach full Claude Code in the vault.
CLIENT_TOKENS_FILE = TOKEN_FILE.with_name("client-tokens")


def load_client_tokens() -> dict[str, str]:
    tokens = {}
    if CLIENT_TOKENS_FILE.exists():
        for line in CLIENT_TOKENS_FILE.read_text().splitlines():
            parts = line.split()
            if len(parts) == 2 and not line.lstrip().startswith("#"):
                tokens[parts[1]] = parts[0]
    return tokens


CLIENT_TOKENS = load_client_tokens()

# ---------------------------------------------------------------- image handling

_DATA_URL = re.compile(r"^data:(?P<mt>image/[\w.+-]+);base64,(?P<data>.*)$", re.S)
_ALLOWED_MEDIA = {"image/png", "image/jpeg", "image/gif", "image/webp"}


def _sniff(raw: bytes) -> str:
    if raw.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if raw.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if raw.startswith((b"GIF87a", b"GIF89a")):
        return "image/gif"
    if raw[:4] == b"RIFF" and raw[8:12] == b"WEBP":
        return "image/webp"
    raise HTTPException(415, "unrecognized image format (need png/jpeg/gif/webp)")


def image_block(src: str | bytes, media_type: str | None = None) -> dict:
    """Accepts a data: URL, bare base64, raw bytes, or a filesystem path."""
    if isinstance(src, bytes):
        raw = src
    elif m := _DATA_URL.match(src.strip()):
        media_type = media_type or m.group("mt")
        raw = base64.b64decode(m.group("data"))
    elif (p := Path(src).expanduser()).is_file():
        raw = p.read_bytes()
    else:
        raw = base64.b64decode(re.sub(r"\s+", "", src), validate=False)

    media_type = media_type if media_type in _ALLOWED_MEDIA else _sniff(raw)
    return {
        "type": "image",
        "source": {
            "type": "base64",
            "media_type": media_type,
            "data": base64.b64encode(raw).decode(),
        },
    }


def content_blocks(prompt: str, images: list[str] | None, image_bytes: list[bytes] | None = None) -> list[dict]:
    blocks: list[dict] = [image_block(i) for i in (images or [])]
    blocks += [image_block(b) for b in (image_bytes or [])]
    # Images first, then the instruction — the model attends better to a question
    # that arrives after the material it is about.
    blocks.append({"type": "text", "text": prompt})
    return blocks


# ---------------------------------------------------------------- clipboard (wayland)


async def _run(*argv: str, stdin: bytes | None = None) -> tuple[int, bytes, bytes]:
    p = await asyncio.create_subprocess_exec(
        *argv,
        stdin=asyncio.subprocess.PIPE if stdin is not None else asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    out, err = await p.communicate(stdin)
    return p.returncode or 0, out, err


async def clipboard_read(kind: Literal["text", "image", "auto"] = "auto") -> tuple[str | None, bytes | None]:
    """Returns (text, image_bytes). 'auto' prefers an image if one is on the clipboard."""
    if kind in ("image", "auto"):
        rc, types, _ = await _run("wl-paste", "--list-types")
        available = types.decode(errors="replace").split()
        img = next((t for t in available if t in _ALLOWED_MEDIA), None)
        if img:
            rc, data, err = await _run("wl-paste", "-t", img, "-n")
            if rc == 0 and data:
                return None, data
        if kind == "image":
            return None, None
    rc, data, err = await _run("wl-paste", "-n")
    if rc != 0:
        return None, None
    return data.decode(errors="replace"), None


async def clipboard_write(text: str) -> None:
    """wl-copy forks a daemon that *keeps serving* the selection until another app
    takes ownership. That daemon inherits our pipes, so capturing its output and
    calling communicate() would block for as long as the clipboard stays ours.
    Hand it stdin only, detach it into its own session, and do not wait."""
    proc = await asyncio.create_subprocess_exec(
        "wl-copy",
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.DEVNULL,
        stderr=asyncio.subprocess.DEVNULL,
        start_new_session=True,  # survives this server's process group
    )
    assert proc.stdin
    proc.stdin.write(text.encode())
    await proc.stdin.drain()
    proc.stdin.close()
    # The foreground half exits as soon as the daemon has the data; if it lingers,
    # that is the daemon doing its job, not an error.
    try:
        await asyncio.wait_for(proc.wait(), timeout=2)
    except asyncio.TimeoutError:
        pass


# ---------------------------------------------------------------- session

class ClaudeGone(RuntimeError):
    pass


class Session:
    """One long-lived `claude -p` child process holding one conversation."""

    extra_env: dict[str, str] = {}

    def __init__(self, sid: str, *, cwd: Path, model: str | None, system: str | None,
                 add_dirs: list[str] | None, extra_args: list[str] | None,
                 tools: bool = True):
        self.id = sid
        self.cwd = cwd
        self.model = model
        self.system = system
        self.tools = tools  # fixed at spawn: a process cannot grow or drop tools later
        self.add_dirs = add_dirs or []
        self.extra_args = extra_args or []
        self.proc: asyncio.subprocess.Process | None = None
        self.lock = asyncio.Lock()
        self.last_used = time.time()
        self.turns = 0
        self.cost = 0.0
        self.started_at = time.time()
        self._stderr: deque[str] = deque(maxlen=50)
        self._stderr_task: asyncio.Task | None = None
        self._seen = 0     # events received in the current attempt of a turn
        self._cold = True  # the current attempt started a new process

    # -- process lifecycle

    def _argv(self, resume: bool) -> list[str]:
        argv = [
            CLAUDE_BIN, "-p",
            "--dangerously-skip-permissions",
            "--input-format", "stream-json",
            "--output-format", "stream-json",
            "--include-partial-messages",
            "--verbose",
        ]
        # --resume rehydrates a conversation whose process we already reaped; on a
        # cold session we pin the id up front so the caller has a handle immediately.
        argv += ["--resume", self.id] if resume else ["--session-id", self.id]
        if self.tools:
            if blocked := [t for t in BLOCKED_TOOLS if t.strip()]:
                argv += ["--disallowed-tools", *blocked]
            if self.system:
                argv += ["--append-system-prompt", self.system]
        else:
            # Same recipe as one_shot(): no built-ins, no MCP servers, and a *replaced*
            # system prompt so the agentic default does not fight strict output
            # contracts ("reply with only JSON"). Unlike one_shot() the session still
            # persists to disk, so follow-up turns and --resume keep working.
            argv += ["--tools", "", "--strict-mcp-config"]
            if self.system:
                argv += ["--system-prompt", self.system]
        if self.model:
            argv += ["--model", self.model]
        for d in self.add_dirs:
            argv += ["--add-dir", d]
        return argv + self.extra_args

    async def _spawn(self, resume: bool) -> None:
        self.proc = await asyncio.create_subprocess_exec(
            *self._argv(resume),
            cwd=str(self.cwd),
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            limit=STREAM_LIMIT,
            env={**os.environ, "CLAUDE_CODE_ENTRYPOINT": "claude-bridge", **self.extra_env},
        )
        self._stderr.clear()
        self._stderr_task = asyncio.create_task(self._drain_stderr())

    async def _drain_stderr(self) -> None:
        """stderr must be drained continuously or a full pipe deadlocks the child."""
        assert self.proc and self.proc.stderr
        try:
            async for line in self.proc.stderr:
                self._stderr.append(line.decode(errors="replace").rstrip())
        except (asyncio.CancelledError, ValueError):
            pass

    @property
    def alive(self) -> bool:
        return self.proc is not None and self.proc.returncode is None

    async def ensure(self) -> None:
        if self.alive:
            return
        # turns > 0 means this conversation already exists on disk -> resume it.
        await self._spawn(resume=self.turns > 0)

    async def close(self) -> None:
        if self.proc is None:
            return
        proc, self.proc = self.proc, None
        if self._stderr_task:
            self._stderr_task.cancel()
        try:
            if proc.stdin and not proc.stdin.is_closing():
                proc.stdin.close()
            await asyncio.wait_for(proc.wait(), timeout=10)
        except (asyncio.TimeoutError, BrokenPipeError, ConnectionResetError):
            with_suppress = getattr(proc, "kill", lambda: None)
            try:
                with_suppress()
            except ProcessLookupError:
                pass

    # -- the turn

    async def turn(self, blocks: list[dict], *, timeout: float,
                   sink: asyncio.Queue | None = None) -> dict:
        """Send one user message, pump events until the `result` event, return it.

        The lock serialises turns: two concurrent requests must not interleave on
        one stdin. `sink` receives every event as it arrives (used by SSE).
        """
        async with self.lock:
            self.last_used = time.time()
            try:
                return await asyncio.wait_for(self._turn_inner(blocks, sink), timeout)
            except asyncio.TimeoutError:
                await self.close()  # a wedged turn poisons the process; drop it
                raise HTTPException(504, f"claude did not finish within {timeout:.0f}s (session dropped, conversation is resumable)")

    async def _turn_inner(self, blocks: list[dict], sink: asyncio.Queue | None) -> dict:
        for attempt in (1, 2):
            self._cold = not self.alive
            await self.ensure()
            self._seen = 0
            assert self.proc and self.proc.stdin and self.proc.stdout
            line = json.dumps({"type": "user", "message": {"role": "user", "content": blocks}})
            try:
                self.proc.stdin.write(line.encode() + b"\n")
                await self.proc.stdin.drain()
            except (BrokenPipeError, ConnectionResetError):
                await self._write_failed()
                await self.close()
                if attempt == 1:
                    continue  # process died between ensure() and write; respawn+resume
                raise ClaudeGone("claude stdin closed")

            async for raw in self.proc.stdout:
                if not raw.strip():
                    continue
                try:
                    event = json.loads(raw)
                except json.JSONDecodeError:
                    continue
                self._seen += 1
                if sink:
                    await sink.put(event)
                if event.get("type") == "result":
                    self.turns += 1
                    self.cost += float(event.get("total_cost_usd") or 0)
                    self.last_used = time.time()
                    return event

            # stdout hit EOF without a result -> the child exited mid-turn.
            rc = await self._settle()
            stderr = " | ".join(self._stderr)
            await self.close()
            self._exited(rc, stderr)  # RemoteSession turns the wrapper's exit codes into HTTP errors
            if attempt == 1:
                # Session files rotate and get pruned, so --resume can fail against an
                # id we still consider live. Fall back to a fresh conversation under
                # the same id rather than 500-ing, which is what most wrappers do.
                if re.search(r"no conversation found|could not find|session.*(not found|lost)",
                             stderr, re.I):
                    self.turns = 0  # makes ensure() spawn with --session-id, not --resume
                continue
            raise ClaudeGone("claude exited before returning a result: " + stderr)
        raise ClaudeGone("unreachable")

    async def _settle(self) -> int | None:
        """Exit code of a child whose stdout just closed, with its stderr fully read."""
        if self.proc is None:
            return None
        with suppress(asyncio.TimeoutError):
            await asyncio.wait_for(self.proc.wait(), 5)
        if self._stderr_task:
            with suppress(asyncio.TimeoutError, asyncio.CancelledError):
                await asyncio.wait_for(asyncio.shield(self._stderr_task), 2)
        return self.proc.returncode

    def _exited(self, rc: int | None, stderr: str) -> None:
        """Hook: the child exited mid-turn. Raise to stop the retry; return to let it run."""

    async def _write_failed(self) -> None:
        """Hook: the child was gone before it could be given the turn."""

    def info(self) -> dict:
        return {
            "session_id": self.id,
            "alive": self.alive,
            "tools": self.tools,
            "turns": self.turns,
            "cost_usd": round(self.cost, 6),
            "cwd": str(self.cwd),
            "model": self.model,
            "idle_seconds": round(time.time() - self.last_used, 1),
            "age_seconds": round(time.time() - self.started_at, 1),
            "busy": self.lock.locked(),
        }


SESSIONS: dict[str, Session] = {}


# ---------------------------------------------------------------- Clay routing
#
# A conversation whose folder belongs to a project on a Clay server runs ON that server, so
# Clay lists it and either side can continue it. The routes file names the folders:
#
# Optional remote routes are loaded only when CLAUDE_BRIDGE_ENABLE_CLAY=1.
# Configure hosts and routes in the routes file; local sessions remain the default.
ROUTES_FILE = Path(os.environ.get("CLAUDE_BRIDGE_CLAY_ROUTES", TOKEN_FILE.parent / "clay-routes.json"))
REMOTE_CONNECT_TIMEOUT = int(os.environ.get("CLAUDE_BRIDGE_REMOTE_CONNECT_TIMEOUT", "10"))
# After a server could not be reached, new conversations for it start here for this long
# before the server is tried again (saves the connect timeout on every request).
CLAY_RETRY = float(os.environ.get("CLAUDE_BRIDGE_CLAY_RETRY", "120"))
CLAY_SYNC_STATE = Path(os.environ.get("XDG_STATE_HOME", Path.home() / ".local/state")) / "clay-session-sync/state.json"
_CLAY_DOWN: dict[str, float] = {}  # host -> when it last failed to answer
_SESSION_ID = re.compile(r"^[0-9a-fA-F][0-9a-fA-F-]{7,63}$")


class ClayRoute:
    def __init__(self, raw: dict, hosts: dict):
        self.local = Path(os.path.expanduser(raw["local"])).resolve()
        self.name = raw.get("name") or self.local.name
        self.host = raw["host"]
        host = hosts.get(self.host) or {}
        self.ssh = host.get("ssh", self.host)
        self.command = host.get("command", "bridge-claude")
        self.remote = raw["remote"].rstrip("/")
        self.workspaces = [w.casefold() for w in raw.get("workspaces", [])]
        self.auto_register = bool(raw.get("auto_register", False))

    def to_remote(self, local: str | Path) -> str | None:
        try:
            rel = Path(os.path.expanduser(str(local))).resolve().relative_to(self.local)
        except ValueError:
            return None
        return self.remote if str(rel) == "." else f"{self.remote}/{rel.as_posix()}"

    def to_local(self, remote: str) -> str | None:
        if remote == self.remote:
            return str(self.local)
        if remote.startswith(self.remote + "/"):
            return str(self.local / remote[len(self.remote) + 1:])
        return None

    def owns_remote(self, remote: str) -> bool:
        return remote == self.remote or remote.startswith(self.remote + "/")

    def ssh_argv(self, connect_timeout: int = REMOTE_CONNECT_TIMEOUT) -> list[str]:
        return ["ssh", "-T", "-o", "BatchMode=yes", "-o", f"ConnectTimeout={connect_timeout}",
                self.ssh, self.command]

    def info(self) -> dict:
        return {"name": self.name, "local": str(self.local), "host": self.host, "remote": self.remote,
                "workspaces": self.workspaces, "auto_register": self.auto_register}


_routes: tuple[float, list[ClayRoute]] = (-1.0, [])


def clay_routes() -> list[ClayRoute]:
    global _routes
    if os.environ.get("CLAUDE_BRIDGE_ENABLE_CLAY") != "1":
        return []
    try:
        mtime = ROUTES_FILE.stat().st_mtime
    except OSError:
        return []
    if mtime != _routes[0]:
        try:
            raw = json.loads(ROUTES_FILE.read_text())
            routes = [ClayRoute(r, raw.get("hosts") or {}) for r in raw.get("routes") or []]
            routes.sort(key=lambda r: len(str(r.local)), reverse=True)  # longest prefix first
        except Exception as e:  # a broken file must not take local sessions down with it
            print(f"  clay routes: cannot read {ROUTES_FILE}: {e}", flush=True)
            routes = []
        _routes = (mtime, routes)
    return _routes[1]


def route_for(cwd: str | None, workspace: str | None) -> tuple[ClayRoute, str] | None:
    """The Clay route for a request and the folder it maps to on that server, if any."""
    routes = clay_routes()
    if cwd:
        for r in routes:
            if r.owns_remote(cwd):  # already a server path (a conversation found on the server)
                return r, cwd
            if (remote := r.to_remote(cwd)) is not None:
                return r, remote
        return None
    if workspace:
        for r in routes:
            if workspace.casefold() in r.workspaces:
                return r, r.remote
    return None


def origin_dir(cwd: str | None, workspace: str | None) -> Path | None:
    """The folder on THIS machine for a request that comes from a routed folder or workspace."""
    hit = route_for(cwd, workspace)
    if not hit:
        return None
    local = hit[0].to_local(hit[1])
    return Path(local) if local and Path(local).is_dir() else None


def mirrored(session_id: str) -> bool:
    """clay-session-sync has sent the server everything in this conversation's log here."""
    try:
        st = json.loads(CLAY_SYNC_STATE.read_text())["sessions"].get(session_id) or {}
        return (not st.get("skip") and bool(st.get("local"))
                and Path(st["local"]).stat().st_size <= int(st.get("lsize", -1)))
    except (OSError, ValueError, KeyError, TypeError):
        return False


class _GoLocal(Exception):
    """A routed turn could not reach its server and is to be run here instead."""


async def remote_call(route: ClayRoute, request: dict, *, timeout: float = 20,
                      connect_timeout: int = REMOTE_CONNECT_TIMEOUT) -> dict:
    """One non-conversation request (list / locate / ping) to the wrapper on a Clay server."""
    proc = await asyncio.create_subprocess_exec(
        *route.ssh_argv(connect_timeout), stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
    try:
        out, err = await asyncio.wait_for(proc.communicate(json.dumps(request).encode() + b"\n"), timeout)
    except asyncio.TimeoutError:
        with suppress(ProcessLookupError):
            proc.kill()
        raise HTTPException(504, f"{route.host} did not answer within {timeout:.0f}s")
    if proc.returncode != 0:
        detail = err.decode(errors="replace").strip()[-400:] or f"exit {proc.returncode}"
        raise HTTPException(503, f"{route.host} is unreachable or not ready (is the VPN up?): {detail}")
    try:
        return json.loads(out.decode().strip().splitlines()[-1])
    except (ValueError, IndexError):
        raise HTTPException(502, f"{route.host} sent an unreadable answer")


class RemoteSession(Session):
    """A conversation that runs on a Clay server, inside one of its projects.

    Same stream-json on stdin/stdout as a local child, carried over ssh. `self.cwd` is the
    folder on the server. The wrapper there replaces --dangerously-skip-permissions with the
    server's own permission mode: that flag is this machine's choice, not a shared host's.
    """

    def __init__(self, sid: str, *, route: ClayRoute, **kw: Any):
        super().__init__(sid, **kw)
        self.route = route
        # The server is unreachable: this conversation runs here, in local_cwd, until
        # clay-session-sync has sent the server what was said here (see _turn_inner).
        self.local_mode = False
        self.local_cwd: Path | None = None

    def _local_home(self) -> Path | None:
        """Where this conversation can run on this machine, if it can."""
        if self.turns > 0:  # it has a past: only where this machine has a copy of its log
            found = local_session_cwd(self.id)
            ok = bool(found) and self.route.to_remote(found) is not None and Path(found).is_dir()
            return Path(found) if ok else None
        local = self.route.to_local(str(self.cwd))
        return Path(local) if local and Path(local).is_dir() else None

    def _argv(self, resume: bool) -> list[str]:
        if not self.local_mode:
            return super()._argv(resume)
        there, self.add_dirs = self.add_dirs, [d for d in (self.route.to_local(x) for x in self.add_dirs) if d]
        try:
            return super()._argv(resume)
        finally:
            self.add_dirs = there

    def _unreachable(self, detail: str) -> None:
        """The server did not answer and nothing of this turn ran there: carry on here, or say why not."""
        _CLAY_DOWN[self.route.host] = time.time()
        where = self._local_home()
        if where is None:
            raise HTTPException(503, f"{self.route.host} is unreachable or not ready (is the VPN up?) and this "
                                     f"conversation has no copy on this machine to continue from: {detail}")
        self.local_mode, self.local_cwd = True, where
        print(f"  clay: {self.route.host} unreachable; session {self.id[:8]} runs here in {where} "
              "(clay-session-sync sends it to Clay when the server is back)", flush=True)
        raise _GoLocal()

    async def _turn_inner(self, blocks: list[dict], sink: asyncio.Queue | None) -> dict:
        if not self.alive:
            down = time.time() - _CLAY_DOWN.get(self.route.host, 0) < CLAY_RETRY
            if self.local_mode and not down and mirrored(self.id):
                self.local_mode = False  # the server has every turn that ran here: back to it
            elif not self.local_mode and down and (where := self._local_home()):
                self.local_mode, self.local_cwd = True, where  # it just failed: do not wait for the timeout again
        try:
            return await super()._turn_inner(blocks, sink)
        except _GoLocal:
            return await super()._turn_inner(blocks, sink)

    async def _spawn(self, resume: bool) -> None:
        if self.local_mode:
            there, self.cwd = self.cwd, self.local_cwd or self.cwd
            try:
                await Session._spawn(self, resume)
            finally:
                self.cwd = there
            return
        request = {
            "op": "run", "cwd": str(self.cwd), "sessionId": self.id, "resume": resume,
            "argv": self._argv(resume)[1:],
            "env": {"CLAUDE_CODE_ENTRYPOINT": "claude-bridge", **self.extra_env},
            "autoRegister": self.route.auto_register, "registerRoot": self.route.remote,
        }
        self.proc = await asyncio.create_subprocess_exec(
            *self.route.ssh_argv(),
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            limit=STREAM_LIMIT,
        )
        self._stderr.clear()
        self._stderr_task = asyncio.create_task(self._drain_stderr())
        assert self.proc.stdin
        with suppress(BrokenPipeError, ConnectionResetError):  # the turn's own write reports it
            self.proc.stdin.write(json.dumps(request).encode() + b"\n")
            await self.proc.stdin.drain()

    def _exited(self, rc: int | None, stderr: str) -> None:
        if self.local_mode:
            return
        detail = stderr[-500:] or f"exit {rc}"
        if rc == 76:  # Clay (or another bridge process) is mid-turn in this conversation
            raise HTTPException(409, detail)
        if rc == 77:  # folder not on the server / not in a Clay project
            raise HTTPException(422, detail)
        if rc in (69, 78, 255):  # ssh could not connect, or the server has no AFS access
            if self._seen:  # part of the turn ran there: running it again here would say it twice
                raise HTTPException(503, f"{self.route.host} dropped the connection mid-turn (is the VPN up?); "
                                         f"the turn may have run there, so it was not repeated here: {detail}")
            if self._cold:
                self._unreachable(detail)
            # an idle connection had died: the retry opens a new one
        # 75 = the conversation moved on elsewhere: fall through, the retry resumes from disk.

    async def _write_failed(self) -> None:
        if self.local_mode or not self._cold:
            return
        rc = await self._settle()
        if rc in (69, 78, 255):
            self._unreachable(" | ".join(self._stderr)[-500:] or f"exit {rc}")

    def info(self) -> dict:
        return {**super().info(), "host": self.route.host, "route": self.route.name,
                "local_cwd": str(self.local_cwd) if self.local_mode else self.route.to_local(str(self.cwd)),
                "running": "here (server unreachable; mirrored to Clay by clay-session-sync)" if self.local_mode
                           else "on the server"}


def local_session_cwd(session_id: str) -> str | None:
    """The folder a conversation on this machine's disk was started in."""
    if not _SESSION_ID.match(session_id):
        return None
    for f in (Path.home() / ".claude/projects").glob(f"*/{session_id}.jsonl"):
        try:
            with f.open("rb") as fh:
                head = fh.read(4 * 1024 * 1024).decode(errors="replace")
        except OSError:
            continue
        if m := re.search(r'"cwd":"((?:[^"\\]|\\.)*)"', head):
            with suppress(ValueError):
                return json.loads(f'"{m.group(1)}"')
    return None


async def locate_remote(session_id: str) -> tuple[ClayRoute, str] | None:
    """Find a conversation the bridge has never seen on the Clay servers (one started in Clay)."""
    if not _SESSION_ID.match(session_id):
        return None
    seen: set[str] = set()
    for r in clay_routes():
        if r.host in seen:
            continue
        seen.add(r.host)
        try:
            found = (await remote_call(r, {"op": "locate", "sessionId": session_id},
                                       timeout=12, connect_timeout=5)).get("session")
        except HTTPException:
            continue  # server down: treat as not found, the local fallback applies
        if found and found.get("cwd") and (hit := route_for(found["cwd"], None)):
            return hit
    return None


async def get_session(session_id: str | None, *, cwd: str | None = None, model: str | None = None,
                      system: str | None = None, add_dirs: list[str] | None = None,
                      tools: bool = True, workspace: str | None = None) -> Session:
    if session_id and (s := SESSIONS.get(session_id)):
        return s
    routed = route_for(cwd, workspace) if tools else None
    # A turn that runs here although it comes from a routed folder or workspace (no tools):
    # it runs in that folder, so its log is the folder's and clay-session-sync sends it to Clay.
    here = None if (routed or cwd) else origin_dir(cwd, workspace)
    if session_id:
        # Unknown to us but may exist on disk from an earlier server run, or on a Clay
        # server (started there): adopt it where it lives.
        # The request's tools flag wins here, since nothing else remembers it.
        if routed is None and cwd is None:
            if found := local_session_cwd(session_id):
                # A log here that belongs to a routed folder is the desktop's mirror of a Clay
                # conversation (clay-session-sync): the bridge continues those on the server.
                routed = route_for(found, None) if tools else None
                if routed is None:
                    cwd = found
            elif tools:
                routed = await locate_remote(session_id)
        if routed:
            s = RemoteSession(session_id, route=routed[0], cwd=Path(routed[1]), model=model, system=system,
                              add_dirs=_remote_dirs(routed[0], add_dirs), extra_args=[], tools=tools)
        else:
            s = Session(session_id, cwd=Path(cwd or here or VAULT), model=model, system=system,
                        add_dirs=add_dirs, extra_args=[], tools=tools)
        s.turns = 1  # force --resume on first use
        SESSIONS[session_id] = s
        return s

    if len(SESSIONS) >= MAX_SESSIONS:
        oldest = min(SESSIONS.values(), key=lambda x: x.last_used)
        await oldest.close()
        SESSIONS.pop(oldest.id, None)

    sid = str(uuid.uuid4())
    if routed:
        s = RemoteSession(sid, route=routed[0], cwd=Path(routed[1]), model=model, system=system,
                          add_dirs=_remote_dirs(routed[0], add_dirs), extra_args=[], tools=tools)
    else:
        s = Session(sid, cwd=Path(cwd or here or VAULT), model=model, system=system,
                    add_dirs=add_dirs or [str(VAULT)], extra_args=[], tools=tools)
    SESSIONS[sid] = s
    return s


def _remote_dirs(route: ClayRoute, add_dirs: list[str] | None) -> list[str]:
    """--add-dir folders that exist on the server too; local-only folders are dropped, not copied."""
    return [d for d in (route.to_remote(x) for x in add_dirs or []) if d]


async def reaper() -> None:
    while True:
        await asyncio.sleep(60)
        for sid, s in list(SESSIONS.items()):
            if s.alive and not s.lock.locked() and time.time() - s.last_used > IDLE_TTL:
                await s.close()  # keep the record: --resume can rehydrate it


# ---------------------------------------------------------------- app

@asynccontextmanager
async def lifespan(app: FastAPI):
    task = asyncio.create_task(reaper())

    async def warm_tts() -> None:
        """Load Kokoro at boot so the first sentence of a read isn't a 3.5 s stall."""
        try:
            await TTS.start()
            print(f"  kokoro warm on {TTS.device}")
        except Exception as e:
            print(f"  kokoro not available: {e}")

    warm = asyncio.create_task(warm_tts())
    print(f"\n  claude-bridge on http://{HOST}:{PORT}   cwd={VAULT}")
    print(f"  token: {TOKEN}")
    print(f"  console: http://{HOST}:{PORT}/console?token={TOKEN}\n")
    yield
    task.cancel()
    warm.cancel()
    await asyncio.gather(*(s.close() for s in SESSIONS.values()), TTS.stop(),
                         return_exceptions=True)


app = FastAPI(title="claude-bridge", lifespan=lifespan)
app.add_middleware(
    CORSMiddleware,
    allow_origins=ALLOWED_ORIGINS,  # see the configuration block for the rationale
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.middleware("http")
async def log_origins(request: Request, call_next):
    response = await call_next(request)
    if LOG_ORIGINS:
        print(f"  {request.method} {request.url.path} -> {response.status_code}"
              f"  origin={request.headers.get('origin', '-')}"
              f"  host={request.headers.get('host', '-')}", flush=True)
    return response


def _supplied_token(request: Request) -> str:
    return (
        (request.headers.get("authorization") or "").removeprefix("Bearer ").strip()
        # Excalidraw's Anthropic provider sends the configured API key as x-api-key,
        # and refuses to make a request at all if the key field is blank — so the
        # bridge token doubles as the "API key" you paste into its settings.
        or request.headers.get("x-api-key", "")
        or request.headers.get("x-bridge-token", "")
        or request.query_params.get("token", "")
    )


async def auth(request: Request) -> None:
    if not secrets.compare_digest(_supplied_token(request), TOKEN):
        raise HTTPException(401, "bad or missing token")


async def auth_chat(request: Request) -> None:
    """The master token, or a chat-only client token (sets request.state.chat_only)."""
    supplied = _supplied_token(request)
    if secrets.compare_digest(supplied, TOKEN):
        request.state.chat_only = False
        return
    if any(secrets.compare_digest(supplied, t) for t in CLIENT_TOKENS):
        request.state.chat_only = True
        return
    raise HTTPException(401, "bad or missing token")


class QueryIn(BaseModel):
    prompt: str
    images: list[str] = Field(default_factory=list, description="data: URLs, bare base64, or file paths")
    session_id: str | None = None
    clipboard: Literal["off", "text", "image", "auto"] = "off"
    cwd: str | None = None
    workspace: str | None = Field(default=None, description=(
        "name of the workspace the request comes from (the Obsidian vault name). Used only "
        "when cwd is not given, to pick a Clay route; unknown names run in the default folder."))
    model: str | None = None
    system: str | None = Field(default=None, description="appended to the system prompt "
                               "(replaces it when tools=false)")
    add_dirs: list[str] = Field(default_factory=list)
    timeout: float = DEFAULT_TIMEOUT
    tools: bool = Field(default=True, description=(
        "false runs the session with no tools and no MCP servers, and makes `system` "
        "REPLACE the system prompt instead of appending to it. Fixed when the session "
        "is created; a model id ending in -agent forces true."))


async def _prepare(body: QueryIn) -> tuple[Session, list[dict]]:
    prompt, extra_bytes = body.prompt, []
    if body.clipboard != "off":
        text, img = await clipboard_read(body.clipboard)
        if img:
            extra_bytes.append(img)
        elif text:
            prompt = f"{prompt}\n\n<clipboard>\n{text}\n</clipboard>"
    # Same convention as the API shims: "<model>-agent" means full Claude Code.
    model, tools = body.model, body.tools
    if model and model.endswith("-agent"):
        model, tools = model[: -len("-agent")], True
    session = await get_session(body.session_id, cwd=body.cwd, model=model,
                                system=body.system, add_dirs=body.add_dirs or None,
                                tools=tools, workspace=body.workspace)
    blocks = content_blocks(prompt, body.images, extra_bytes)
    if LOG_QUERIES:
        sizes = [f"{len(b['source']['data']) * 3 // 4 // 1024}KB" for b in blocks if b.get("type") == "image"]
        head = " ".join(prompt.split())[:110]
        print(f"  query> session={session.id[:8]} turn={session.turns + 1} model={model or '-'} tools={tools} "
              f"images={sizes} prompt={len(prompt)}ch \"{head}\"", flush=True)
    return session, blocks


def _shape(session: Session, result: dict) -> dict:
    if LOG_QUERIES:
        u = result.get("usage") or {}
        think = (u.get("output_tokens_details") or {}).get("thinking_tokens", 0)
        head = " ".join(str(result.get("result") or "").split())[:160]
        print(f"  query< session={session.id[:8]} {result.get('duration_ms')}ms thinking={think} "
              f"out={u.get('output_tokens')} ok={not result.get('is_error')} \"{head}\"", flush=True)
    return {
        "ok": not result.get("is_error"),
        "result": result.get("result"),
        "session_id": result.get("session_id") or session.id,
        "subtype": result.get("subtype"),
        "num_turns": result.get("num_turns"),
        "duration_ms": result.get("duration_ms"),
        # Reported by the CLI whichever way you authenticate. On a subscription this is
        # a notional list-price equivalent, NOT a charge — clients should label it as such.
        "cost_usd": result.get("total_cost_usd"),
        "session_cost_usd": round(session.cost, 6),
        "usage": result.get("usage") or {},
        "permission_denials": result.get("permission_denials"),
    }


@app.post("/query", dependencies=[Depends(auth)])
async def query(body: QueryIn):
    """One turn, blocking, JSON in / JSON out. The workhorse."""
    session, blocks = await _prepare(body)
    try:
        result = await session.turn(blocks, timeout=body.timeout)
    except ClaudeGone as e:
        raise HTTPException(502, str(e))
    return _shape(session, result)


@app.post("/query/stream", dependencies=[Depends(auth)])
async def query_stream(body: QueryIn):
    """Same input, streamed as SSE: text deltas, tool calls, then a final result."""
    session, blocks = await _prepare(body)
    sink: asyncio.Queue = asyncio.Queue()

    async def run():
        try:
            return await session.turn(blocks, timeout=body.timeout, sink=sink)
        finally:
            await sink.put(None)

    task = asyncio.create_task(run())

    async def sse():
        def emit(kind: str, payload: Any) -> str:
            return f"event: {kind}\ndata: {json.dumps(payload)}\n\n"

        yield emit("session", {"session_id": session.id})
        while (event := await sink.get()) is not None:
            t = event.get("type")
            if t == "stream_event":
                d = event.get("event", {}).get("delta", {})
                if d.get("type") == "text_delta":
                    yield emit("delta", {"text": d["text"]})
                elif d.get("type") == "thinking_delta":
                    yield emit("thinking", {"text": d["thinking"]})
            elif t == "assistant":
                for c in event.get("message", {}).get("content", []):
                    if c.get("type") == "tool_use":
                        yield emit("tool", {"name": c.get("name"), "input": c.get("input")})
            elif t == "result":
                yield emit("result", _shape(session, event))
        try:
            await task
        except Exception as e:  # surface a mid-stream failure to the client
            yield emit("error", {"detail": str(e)})

    return StreamingResponse(sse(), media_type="text/event-stream",
                             headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})


@app.post("/session/{session_id}/message", dependencies=[Depends(auth)])
async def follow_up(session_id: str, body: QueryIn):
    """Push another user turn into a live session.

    This is what 'sending keypresses to the agent' actually means in headless mode:
    with --dangerously-skip-permissions Claude never blocks on a prompt, so there is
    no keystroke to send — there is only the next user message.
    """
    body.session_id = session_id
    return await query(body)


@app.post("/upload", dependencies=[Depends(auth)])
async def upload(prompt: str = Form(...), session_id: str | None = Form(None),
                 timeout: float = Form(DEFAULT_TIMEOUT), files: list[UploadFile] = File(default=[])):
    """multipart variant — for a real paste/drop of image files from a UI."""
    session = await get_session(session_id)
    blobs = [await f.read() for f in files]
    try:
        result = await session.turn(content_blocks(prompt, None, blobs), timeout=timeout)
    except ClaudeGone as e:
        raise HTTPException(502, str(e))
    return _shape(session, result)


@app.get("/clipboard", dependencies=[Depends(auth)])
async def clipboard_get(kind: Literal["text", "image", "auto"] = "auto"):
    text, img = await clipboard_read(kind)
    return {
        "text": text,
        "image": f"data:{_sniff(img)};base64,{base64.b64encode(img).decode()}" if img else None,
    }


class ClipIn(BaseModel):
    text: str


@app.post("/clipboard", dependencies=[Depends(auth)])
async def clipboard_set(body: ClipIn):
    await clipboard_write(body.text)
    return {"ok": True, "bytes": len(body.text)}


@app.get("/sessions", dependencies=[Depends(auth)])
async def sessions():
    return {"sessions": [s.info() for s in SESSIONS.values()]}


@app.get("/clay/routes", dependencies=[Depends(auth)])
async def clay_routes_info(check: bool = False):
    """The Clay routes in force. check=1 also asks each server whether it and Clay are up."""
    routes = clay_routes()
    out: dict[str, Any] = {"file": str(ROUTES_FILE), "routes": [r.info() for r in routes]}
    if check:
        hosts: dict[str, Any] = {}
        for r in routes:
            if r.host in hosts:
                continue
            try:
                hosts[r.host] = await remote_call(r, {"op": "ping"}, timeout=15, connect_timeout=5)
            except HTTPException as e:
                hosts[r.host] = {"ok": False, "error": e.detail}
        out["hosts"] = hosts
    return out


@app.get("/clay/sessions", dependencies=[Depends(auth)])
async def clay_sessions(cwd: str | None = None, workspace: str | None = None, limit: int = 100):
    """Conversations Clay knows in the routed projects, newest first, wherever they started.

    Continue one with POST /session/{sessionId}/message: the bridge finds it on the server.
    cwd / workspace narrow the list to one route's folder.
    """
    routes = clay_routes()
    only = route_for(cwd, workspace) if (cwd or workspace) else None
    if (cwd or workspace) and only is None:
        return {"sessions": []}
    seen: set[tuple[str, str | None]] = set()
    sessions: list[dict] = []
    for r in routes:
        if only and r is not only[0]:
            continue
        path = only[1] if only else None
        if (r.host, path) in seen:
            continue
        seen.add((r.host, path))
        res = await remote_call(r, {"op": "list", "path": path, "limit": limit})
        if not res.get("ok"):
            raise HTTPException(502, f"{r.host}: {res.get('error')}")
        for item in res.get("sessions") or []:
            owner = route_for(item.get("cwd"), None)
            if owner is None:
                continue  # a project outside the routed folders
            live = SESSIONS.get(item.get("sessionId") or "")
            sessions.append({**item, "host": r.host, "route": owner[0].name,
                             "local_cwd": owner[0].to_local(item["cwd"]),
                             "held_here": bool(live and live.alive)})
    sessions.sort(key=lambda x: x.get("lastActivity") or 0, reverse=True)
    return {"sessions": sessions[:limit]}


@app.delete("/session/{session_id}", dependencies=[Depends(auth)])
async def drop_session(session_id: str):
    s = SESSIONS.pop(session_id, None)
    if not s:
        raise HTTPException(404, "no such session")
    await s.close()
    return {"ok": True}


# ---------------------------------------------------------------- one-shot (API shims)


async def one_shot(blocks: list[dict], *, system: str | None = None, tools: bool = False,
                   model: str | None = None, cwd: Path | None = None,
                   timeout: float = DEFAULT_TIMEOUT, keep: bool = False) -> dict:
    """Run a single stateless turn in a throwaway process.

    The API shims are stateless by contract — every client request carries the whole
    conversation — so mapping them onto Claude Code's *stateful* sessions invites
    history divergence. Flattening to one fresh turn sidesteps that entirely.

    keep=True writes the turn's log like any other conversation: used when the request comes
    from a routed folder (cwd is that folder), so clay-session-sync sends it to Clay.
    """
    argv = [
        CLAUDE_BIN, "-p",
        "--dangerously-skip-permissions",
        "--input-format", "stream-json",
        "--output-format", "stream-json",
        "--verbose",
    ]
    if not keep:
        argv.append("--no-session-persistence")  # do not litter ~/.claude with shim traffic
    if tools:
        argv += ["--disallowed-tools", *[t for t in BLOCKED_TOOLS if t.strip()]]
        # Append, so skills/MCP instructions in the default system prompt survive.
        if system:
            argv += ["--append-system-prompt", system]
    else:
        # No tools: the caller wants a model, not an agent. Replacing the system
        # prompt outright matters — the default agentic one fights output contracts
        # like "reply with only a mermaid code block".
        #
        # --tools "" alone is NOT enough: it clears the built-ins but leaves MCP
        # servers connected, and the model will happily reach for mcp__*__read_file
        # instead. --strict-mcp-config with no --mcp-config loads zero servers.
        argv += ["--tools", "", "--strict-mcp-config"]
        if system:
            argv += ["--system-prompt", system]
    if model and model.startswith("claude"):
        argv += ["--model", model]

    proc = await asyncio.create_subprocess_exec(
        *argv, cwd=str(cwd or VAULT),
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE, limit=STREAM_LIMIT,
        env={**os.environ, "CLAUDE_CODE_ENTRYPOINT": "claude-bridge"},
    )
    assert proc.stdin and proc.stdout and proc.stderr
    err_task = asyncio.create_task(proc.stderr.read())

    async def pump() -> dict:
        assert proc.stdin and proc.stdout
        proc.stdin.write(json.dumps({"type": "user", "message": {"role": "user", "content": blocks}}).encode() + b"\n")
        await proc.stdin.drain()
        async for raw in proc.stdout:
            if raw.strip() and (ev := json.loads(raw)).get("type") == "result":
                return ev
        err = (await err_task).decode(errors="replace")[-400:]
        raise HTTPException(502, f"claude exited without a result: {err}")

    try:
        return await asyncio.wait_for(pump(), timeout)
    except asyncio.TimeoutError:
        raise HTTPException(504, f"claude did not finish within {timeout:.0f}s")
    finally:
        if keep and proc.returncode is None and proc.stdin and not proc.stdin.is_closing():
            # Let it end by itself, so the log is complete and its Stop hook starts the Clay sync.
            with suppress(Exception):
                proc.stdin.close()
                await asyncio.wait_for(proc.wait(), 8)
        err_task.cancel()
        if proc.returncode is None:
            try:
                proc.kill()
            except ProcessLookupError:
                pass
        await asyncio.gather(proc.wait(), return_exceptions=True)


def _shim_home(request: Request, body: dict, workspace: str | None) -> Path | None:
    """The routed folder a shim request comes from, if it says so: /w/<workspace>/v1/... in the
    URL (for clients where only the base URL can be set), a `workspace` or `cwd` field in the
    body, or an X-Bridge-Workspace header."""
    ws = workspace or body.get("workspace") or request.headers.get("x-bridge-workspace")
    cwd = body.get("cwd")
    return origin_dir(cwd if isinstance(cwd, str) and cwd else None, ws if isinstance(ws, str) and ws else None)


def _norm_content(content: Any) -> list[dict]:
    """Accept Anthropic blocks, OpenAI blocks, or a bare string."""
    if isinstance(content, str):
        return [{"type": "text", "text": content}]
    out: list[dict] = []
    for c in content or []:
        if not isinstance(c, dict):
            continue
        t = c.get("type")
        if t == "text":
            out.append({"type": "text", "text": c.get("text", "")})
        elif t == "image":
            src = c.get("source", {})
            if src.get("type") == "base64":
                out.append(c)
            elif url := (src.get("url") or src.get("data")):
                out.append(image_block(url))
        elif t == "image_url":  # OpenAI shape, incl. the data: URLs Excalidraw sends
            if url := (c.get("image_url") or {}).get("url"):
                out.append(image_block(url))
    return out


def _flatten(messages: list[dict]) -> tuple[list[dict], str]:
    """Collapse a chat history into one turn, keeping images as real blocks.

    Prior turns become a labelled transcript; the final user message stays verbatim
    so any output contract in it lands last and closest to the model's attention.
    """
    blocks: list[dict] = []
    transcript: list[str] = []
    convo = [m for m in messages if m.get("role") != "system"]
    for m in convo[:-1]:
        parts = _norm_content(m.get("content"))
        text = " ".join(p["text"] for p in parts if p["type"] == "text")
        blocks += [p for p in parts if p["type"] == "image"]
        if text:
            transcript.append(f"{m.get('role', 'user').upper()}: {text}")
    if convo:
        blocks += _norm_content(convo[-1].get("content"))
    prefix = "Earlier turns:\n" + "\n\n".join(transcript) + "\n\n---\n\n" if transcript else ""
    return blocks, prefix


@app.post("/v1/messages", dependencies=[Depends(auth_chat)])
@app.post("/messages", dependencies=[Depends(auth_chat)])
@app.post("/w/{workspace}/v1/messages", dependencies=[Depends(auth_chat)])
@app.post("/w/{workspace}/messages", dependencies=[Depends(auth_chat)])
async def anthropic_messages(request: Request, workspace: str | None = None):
    """Anthropic Messages API shim, backed by the `claude` binary.

    Point the Excalidraw plugin's Anthropic provider profile at this server and its
    native AI (text-to-diagram, wireframe-to-code) runs on your subscription with no
    API key. A model id containing 'agent' turns on tools/skills/MCP; anything else
    runs tool-free, which is what the native flows' output contracts need.
    """
    body = await request.json()
    model = (body.get("model") or "").strip()
    agentic = "agent" in model.lower()
    if agentic and request.state.chat_only:
        raise HTTPException(403, "agent models need the master token")
    real_model = re.sub(r"[-_]?agent", "", model) or None

    blocks, prefix = _flatten(body.get("messages") or [])
    system = body.get("system")
    if isinstance(system, list):  # the API also allows an array of text blocks
        system = "\n\n".join(b.get("text", "") for b in system if isinstance(b, dict))
    if prefix:
        blocks.insert(0, {"type": "text", "text": prefix})
    if not blocks:
        raise HTTPException(400, "no usable content in messages[]")

    home = _shim_home(request, body, workspace)
    result = await one_shot(blocks, system=system, tools=agentic, model=real_model,
                            timeout=float(body.get("timeout") or DEFAULT_TIMEOUT), cwd=home, keep=home is not None)
    text = result.get("result") or ""
    usage = result.get("usage") or {}
    return JSONResponse({
        "id": f"msg_{result.get('uuid', uuid.uuid4())}",
        "type": "message",
        "role": "assistant",
        "model": real_model or "claude-bridge",
        "content": [{"type": "text", "text": text}],
        # Only ever emit values the spec defines; "stop_sequence" would be a lie here.
        "stop_reason": "max_tokens" if result.get("subtype") == "error_max_turns" else "end_turn",
        "stop_sequence": None,
        # Pass the CLI's real numbers through. Cache tokens matter most: on a warm
        # session most input is cache reads, and the usual len/4 estimate overstates
        # cost by an order of magnitude.
        "usage": {
            "input_tokens": usage.get("input_tokens", 0),
            "output_tokens": usage.get("output_tokens", 0),
            "cache_creation_input_tokens": usage.get("cache_creation_input_tokens", 0),
            "cache_read_input_tokens": usage.get("cache_read_input_tokens", 0),
        },
    })


@app.post("/v1/chat/completions", dependencies=[Depends(auth_chat)])
@app.post("/chat/completions", dependencies=[Depends(auth_chat)])
@app.post("/w/{workspace}/v1/chat/completions", dependencies=[Depends(auth_chat)])
@app.post("/w/{workspace}/chat/completions", dependencies=[Depends(auth_chat)])
async def openai_chat_completions(request: Request, workspace: str | None = None):
    """OpenAI chat-completions shim — for the plugin's 'openai-compatible' provider
    and for any other local tool that speaks this shape."""
    body = await request.json()
    model = (body.get("model") or "").strip()
    agentic = "agent" in model.lower()
    if agentic and request.state.chat_only:
        raise HTTPException(403, "agent models need the master token")
    real_model = re.sub(r"[-_]?agent", "", model) or None

    messages = body.get("messages") or []
    system = "\n\n".join(
        m["content"] if isinstance(m.get("content"), str) else
        " ".join(p.get("text", "") for p in m.get("content", []) if isinstance(p, dict))
        for m in messages if m.get("role") == "system"
    ).strip() or None

    blocks, prefix = _flatten(messages)
    if prefix:
        blocks.insert(0, {"type": "text", "text": prefix})
    if not blocks:
        raise HTTPException(400, "no usable content in messages[]")

    home = _shim_home(request, body, workspace)
    result = await one_shot(blocks, system=system, tools=agentic, model=real_model,
                            timeout=float(body.get("timeout") or DEFAULT_TIMEOUT), cwd=home, keep=home is not None)
    usage = result.get("usage") or {}
    return JSONResponse({
        "id": f"chatcmpl-{result.get('uuid', uuid.uuid4())}",
        "object": "chat.completion",
        "created": int(result.get("duration_ms", 0)),
        "model": real_model or "claude-bridge",
        "choices": [{
            "index": 0,
            "message": {"role": "assistant", "content": result.get("result") or ""},
            "finish_reason": "stop",
        }],
        "usage": {
            "prompt_tokens": usage.get("input_tokens", 0),
            "completion_tokens": usage.get("output_tokens", 0),
            "total_tokens": usage.get("input_tokens", 0) + usage.get("output_tokens", 0),
        },
    })


# ---------------------------------------------------------------- codex

CODEX_BIN = os.environ.get("CLAUDE_BRIDGE_CODEX_BIN", shutil.which("codex") or "codex")
_EXT = {"image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp"}


def _split_blocks(blocks: list[dict]) -> tuple[str, list[tuple[str, bytes]]]:
    """Codex takes one prompt on stdin and images as files, so flatten accordingly."""
    texts: list[str] = []
    images: list[tuple[str, bytes]] = []
    for b in blocks:
        if b.get("type") == "text" and b.get("text"):
            texts.append(b["text"])
        elif b.get("type") == "image":
            src = b.get("source") or {}
            if src.get("type") == "base64":
                images.append((src.get("media_type", "image/png"), base64.b64decode(src["data"])))
    return "\n\n".join(texts), images


async def codex_one_shot(prompt: str, images: list[tuple[str, bytes]], *, model: str | None = None,
                         sandbox: str = "read-only", cwd: Path | None = None,
                         timeout: float = DEFAULT_TIMEOUT) -> dict:
    """One non-interactive Codex turn.

    Prompt goes over stdin (the `-` argument) rather than argv — a long chat history
    blows past ARG_MAX otherwise. `--json` is only for the usage numbers; the reply
    itself comes from `-o`, which is the one output the CLI guarantees is just the
    final message.
    """
    tmp = Path(tempfile.mkdtemp(prefix="claude-bridge-codex-"))
    try:
        last = tmp / "last.txt"
        argv = [CODEX_BIN, "exec", "--ephemeral", "--skip-git-repo-check", "--json",
                "-s", sandbox, "-o", str(last)]
        for i, (media_type, raw) in enumerate(images):
            path = tmp / f"image-{i}.{_EXT.get(media_type, 'png')}"
            path.write_bytes(raw)
            argv += ["-i", str(path)]
        if model:
            argv += ["-m", model]
        argv.append("-")  # read the prompt from stdin

        proc = await asyncio.create_subprocess_exec(
            *argv, cwd=str(cwd or VAULT),
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE, limit=STREAM_LIMIT,
        )
        try:
            out, err = await asyncio.wait_for(proc.communicate(prompt.encode()), timeout)
        except asyncio.TimeoutError:
            with suppress(ProcessLookupError):
                proc.kill()
            await asyncio.gather(proc.wait(), return_exceptions=True)
            raise HTTPException(504, f"codex did not finish within {timeout:.0f}s")

        usage: dict = {}
        for line in out.decode(errors="replace").splitlines():
            if not line.strip():
                continue
            try:
                event = json.loads(line)
            except json.JSONDecodeError:
                continue
            if event.get("type") == "turn.completed" and isinstance(event.get("usage"), dict):
                usage = event["usage"]

        text = last.read_text(errors="replace").strip() if last.exists() else ""
        if not text:
            detail = err.decode(errors="replace")[-400:] or "codex produced no final message"
            raise HTTPException(502, f"codex returned nothing: {detail}")
        return {"text": text, "usage": usage}
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


@app.post("/codex/v1/chat/completions", dependencies=[Depends(auth)])
@app.post("/codex/chat/completions", dependencies=[Depends(auth)])
async def codex_chat_completions(request: Request):
    """OpenAI chat-completions shim backed by the local `codex` binary.

    Point Excalidraw's OpenAI-compatible profile at .../codex/v1 and Codex becomes a
    selectable *text* model. It reads images (vision) but cannot generate them — see
    /codex/v1/images/generations.
    """
    body = await request.json()
    raw_model = (body.get("model") or "").strip()
    agentic = "agent" in raw_model.lower()
    model = re.sub(r"[-_]?agent", "", raw_model).strip()
    # A bare "codex" alias means "whatever the CLI defaults to"; anything else is a
    # real model id worth forwarding.
    if model.lower() in ("", "codex", "codex-cli"):
        model = None

    messages = body.get("messages") or []
    system = "\n\n".join(
        m["content"] if isinstance(m.get("content"), str) else
        " ".join(p.get("text", "") for p in m.get("content", []) if isinstance(p, dict))
        for m in messages if m.get("role") == "system"
    ).strip()

    blocks, prefix = _flatten(messages)
    prompt, images = _split_blocks(blocks)
    prompt = "\n\n".join(p for p in (system, prefix.strip(), prompt) if p)
    if not prompt and not images:
        raise HTTPException(400, "no usable content in messages[]")

    result = await codex_one_shot(
        prompt, images, model=model,
        # Read-only by default: as a chat model Codex has no business writing files.
        sandbox="workspace-write" if agentic else "read-only",
        timeout=float(body.get("timeout") or DEFAULT_TIMEOUT),
    )
    u = result["usage"]
    prompt_tokens = u.get("input_tokens", 0)
    completion_tokens = u.get("output_tokens", 0) + u.get("reasoning_output_tokens", 0)
    return JSONResponse({
        "id": f"chatcmpl-codex-{uuid.uuid4()}",
        "object": "chat.completion",
        "created": int(time.time()),
        "model": raw_model or "codex",
        "choices": [{
            "index": 0,
            "message": {"role": "assistant", "content": result["text"]},
            "finish_reason": "stop",
        }],
        "usage": {
            "prompt_tokens": prompt_tokens,
            "completion_tokens": completion_tokens,
            "total_tokens": prompt_tokens + completion_tokens,
            "prompt_tokens_details": {"cached_tokens": u.get("cached_input_tokens", 0)},
        },
    })


@app.post("/codex/v1/images/generations", dependencies=[Depends(auth)])
@app.post("/codex/v1/images/edits", dependencies=[Depends(auth)])
@app.post("/codex/v1/images/variations", dependencies=[Depends(auth)])
@app.post("/codex/images/generations", dependencies=[Depends(auth)])
async def codex_images_unsupported():
    """Explicit, actionable failure rather than a confusing 404.

    Codex is a coding agent: `codex exec -i` accepts images as *input* only. There is
    no image-generation surface in the CLI, so no shim can conjure one.
    """
    raise HTTPException(501, "codex cannot generate or edit images — it is a coding agent "
                              "whose --image flag is input-only. Configure a real image "
                              "provider (OpenAI/Gemini/xAI) or a local diffusion server.")


@app.get("/codex/v1/models", dependencies=[Depends(auth)])
async def codex_models():
    return {"object": "list", "data": [
        {"id": i, "object": "model", "owned_by": "claude-bridge-codex"}
        for i in ("codex", "codex-agent", "gpt-5-codex", "gpt-5-codex-agent")
    ]}


@app.get("/v1/models", dependencies=[Depends(auth_chat)])
@app.get("/w/{workspace}/v1/models", dependencies=[Depends(auth_chat)])
async def list_models(workspace: str | None = None):
    ids = ["claude-opus-5", "claude-sonnet-5", "claude-haiku-4-5-20251001"]
    return {"object": "list", "data": [
        {"id": i, "object": "model", "owned_by": "claude-bridge"} for i in ids + [f"{i}-agent" for i in ids]
    ]}


# ---------------------------------------------------------------- images (ComfyUI)

import comfy  # noqa: E402  (kept next to its endpoints for readability)


def _images_response(blobs: list[bytes], revised: str) -> JSONResponse:
    return JSONResponse({
        "created": int(time.time()),
        "data": [{"b64_json": comfy.b64(b), "revised_prompt": revised} for b in blobs],
    })


async def _generate(graph_fn, *, n: int, timeout: float, **kw) -> list[bytes]:
    """ComfyUI runs one graph per image; n>1 means n queued graphs with fresh seeds."""
    out: list[bytes] = []
    for _ in range(max(1, min(n, 4))):
        graph = graph_fn(seed=secrets.randbelow(2**31), **kw)
        out += await comfy.run_graph(graph, timeout)
    return out[:max(1, n)]


@app.post("/images/v1/images/generations", dependencies=[Depends(auth)])
@app.post("/images/images/generations", dependencies=[Depends(auth)])
async def images_generations(request: Request):
    body = await request.json()
    prompt = (body.get("prompt") or "").strip()
    if not prompt:
        raise HTTPException(400, "prompt is required")
    w, h = comfy.parse_size(body.get("size"))
    try:
        blobs = await _generate(
            lambda seed: comfy.graph_txt2img(prompt, w, h, seed),
            n=int(body.get("n") or 1), timeout=float(body.get("timeout") or DEFAULT_TIMEOUT))
    except comfy.ComfyError as e:
        raise HTTPException(502, f"ComfyUI: {e}")
    return _images_response(blobs, prompt)


@app.post("/images/v1/images/edits", dependencies=[Depends(auth)])
@app.post("/images/images/edits", dependencies=[Depends(auth)])
async def images_edits(
    prompt: str = Form(""),
    size: str | None = Form(None),
    n: int = Form(1),
    image: UploadFile = File(...),
    mask: UploadFile | None = File(None),
):
    """Masked inpaint when a mask is supplied, prompt-driven img2img when not.

    Excalidraw uses BOTH: mask-edit mode sends a mask built from your drawn shapes;
    with mask-edit off it flattens the shapes into the source and expects a transform.
    """
    src = await image.read()
    try:
        image_name = await comfy.upload(src, "bridge-src.png")
        if mask is not None:
            raw_mask = await mask.read()
            mask_name = await comfy.upload(comfy.mask_to_comfy(raw_mask), "bridge-mask.png")
            blobs = await _generate(
                lambda seed: comfy.graph_inpaint(prompt, image_name, mask_name, seed),
                n=n, timeout=DEFAULT_TIMEOUT)
        else:
            blobs = await _generate(
                lambda seed: comfy.graph_img2img(prompt, image_name, 0.75, seed),
                n=n, timeout=DEFAULT_TIMEOUT)
    except comfy.ComfyError as e:
        raise HTTPException(502, f"ComfyUI: {e}")
    return _images_response(blobs, prompt)


@app.post("/images/v1/images/variations", dependencies=[Depends(auth)])
@app.post("/images/images/variations", dependencies=[Depends(auth)])
async def images_variations(size: str | None = Form(None), n: int = Form(1),
                            image: UploadFile = File(...)):
    src = await image.read()
    try:
        image_name = await comfy.upload(src, "bridge-var.png")
        blobs = await _generate(
            lambda seed: comfy.graph_img2img("", image_name, 0.6, seed),
            n=n, timeout=DEFAULT_TIMEOUT)
    except comfy.ComfyError as e:
        raise HTTPException(502, f"ComfyUI: {e}")
    return _images_response(blobs, "")


@app.get("/images/v1/models", dependencies=[Depends(auth)])
async def images_models():
    return {"object": "list", "data": [
        {"id": "flux-dev", "object": "model", "owned_by": "comfyui"},
    ]}


@app.get("/images/health", dependencies=[Depends(auth)])
async def images_health():
    try:
        return await comfy.health()
    except Exception as e:  # ComfyUI down is the common case; say so plainly
        raise HTTPException(503, f"ComfyUI unreachable at {comfy.COMFY_URL}: {e}")


# ---------------------------------------------------------------- speech (Kokoro)

import tts  # noqa: E402

TTS = tts.KokoroWorker()


@app.post("/v1/audio/speech", dependencies=[Depends(auth)])
@app.post("/audio/speech", dependencies=[Depends(auth)])
async def audio_speech(request: Request):
    """OpenAI speech API backed by local Kokoro on the GPU.

    obsidian-aloud-tts requests one sentence at a time and buffers ahead while the
    current one plays, so the number that matters here is per-sentence latency, not
    throughput. The worker stays warm to keep that in the tens of milliseconds.
    """
    body = await request.json()
    text = (body.get("input") or "").strip()
    if not text:
        raise HTTPException(400, "input is required")
    fmt = (body.get("response_format") or "mp3").lower()
    if fmt not in tts.CONTENT_TYPES:
        raise HTTPException(400, f"unsupported response_format {fmt!r}")
    try:
        speed = float(body.get("speed") or 1.0)
    except (TypeError, ValueError):
        speed = 1.0
    try:
        wav = await TTS.synth(text, tts.resolve_voice(body.get("voice")),
                              max(0.25, min(speed, 4.0)))
        audio = await tts.transcode(wav, fmt)
    except tts.TTSError as e:
        raise HTTPException(502, f"kokoro: {e}")
    return Response(content=audio, media_type=tts.CONTENT_TYPES[fmt],
                    headers={"Cache-Control": "no-store"})


@app.get("/v1/audio/voices", dependencies=[Depends(auth)])
async def audio_voices():
    cache = Path.home() / ".cache/huggingface/hub/models--hexgrad--Kokoro-82M"
    local = sorted(p.stem for p in cache.rglob("*.pt")) if cache.exists() else []
    return {"default": tts.DEFAULT_VOICE, "cached_locally": local,
            "openai_aliases": tts.OPENAI_VOICES,
            "note": "any Kokoro voice id works; uncached ones download on first use"}


@app.get("/v1/audio/health", dependencies=[Depends(auth)])
async def audio_health():
    try:
        await TTS.start()
    except tts.TTSError as e:
        raise HTTPException(503, str(e))
    return {"ok": True, "alive": TTS.alive, "device": TTS.device,
            "python": tts.KOKORO_PYTHON, "ffmpeg": bool(tts.FFMPEG)}


# ---------------------------------------------------------------- pdf text

_HYPHEN = re.compile(r"(\w)-\n(\w)")
_SOFT_WRAP = re.compile(r"(?<![\n.!?:;])\n(?!\n)")
_WS = re.compile(r"[ \t]{2,}")
_SENTENCE = re.compile(r"(?<=[.!?])[\s ]+(?=[\"'“(\[]?[A-Z0-9])")
_LIGATURES = str.maketrans({"ﬁ": "fi", "ﬂ": "fl", "ﬀ": "ff", "ﬃ": "ffi", "ﬄ": "ffl",
                            "‘": "'", "’": "'", "“": '"', "”": '"',
                            "–": "-", "—": " - ", " ": " "})


def clean_pdf_text(raw: str) -> str:
    """Make extracted PDF text speakable.

    PDFs wrap lines for *layout*, not meaning, so a naive read gives a sentence broken
    into fragments and words split across a hyphen. Undo both before speaking.
    """
    t = raw.translate(_LIGATURES)
    t = _HYPHEN.sub(r"\1\2", t)      # "quan-\ntum" -> "quantum"
    t = _SOFT_WRAP.sub(" ", t)        # unwrap layout line breaks, keep paragraph breaks
    t = _WS.sub(" ", t)
    return "\n\n".join(p.strip() for p in t.split("\n\n") if p.strip())


def split_sentences(text: str) -> list[str]:
    out: list[str] = []
    for para in text.split("\n\n"):
        for s in _SENTENCE.split(para):
            s = s.strip()
            if not s:
                continue
            # Very long unpunctuated runs (tables, equations) would block playback;
            # break them so the player keeps moving.
            while len(s) > 600:
                cut = s.rfind(" ", 0, 600) or 600
                out.append(s[:cut].strip())
                s = s[cut:].strip()
            if s:
                out.append(s)
    return out


class PdfIn(BaseModel):
    path: str
    start_page: int = 1
    end_page: int | None = None
    sentences: bool = True


@app.post("/pdf/text", dependencies=[Depends(auth)])
async def pdf_text(body: PdfIn):
    """Extract speakable text from a vault PDF, page by page."""
    from pypdf import PdfReader

    p = Path(body.path).expanduser()
    if not p.is_absolute():
        p = VAULT / body.path
    p = p.resolve()
    if VAULT.resolve() not in p.parents and p != VAULT.resolve():
        raise HTTPException(403, "path is outside the vault")
    if not p.is_file():
        raise HTTPException(404, f"no such PDF: {body.path}")

    def _extract() -> dict:
        reader = PdfReader(str(p))
        total = len(reader.pages)
        lo = max(1, body.start_page)
        hi = min(total, body.end_page or total)
        pages = []
        for n in range(lo, hi + 1):
            text = clean_pdf_text(reader.pages[n - 1].extract_text() or "")
            pages.append({
                "page": n,
                "text": text,
                **({"sentences": split_sentences(text)} if body.sentences else {}),
            })
        return {"path": str(p), "total_pages": total,
                "start_page": lo, "end_page": hi, "pages": pages}

    try:
        return await asyncio.to_thread(_extract)
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(500, f"pdf extraction failed: {type(e).__name__}: {e}")


PAPER_FEED_URL = os.environ.get("CLAUDE_BRIDGE_PAPER_FEED_URL", "http://127.0.0.1:8510").rstrip("/")
PAPER_FEED_ENV = Path(os.environ.get("CLAUDE_BRIDGE_PAPER_FEED_ENV", Path.home() / ".config/paper-feed/env"))
PAPER_FEED_ROUTES = {"status", "preview", "history", "request", "build", "add", "dismiss", "feedback", "cancel",
                     "collections", "attach", "attach-status", "taxonomy", "taxonomy-sync"}
ATTACH_MAX = 50 * 1024 * 1024
OBSIDIAN_PATTERN = os.environ.get("CLAUDE_BRIDGE_OBSIDIAN_PATTERN", "^/opt/Obsidian/obsidian( |$)")
_DIRECT = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def _err(status: int, detail: str) -> JSONResponse:
    return JSONResponse({"detail": detail}, status_code=status)


def _paper_feed_token() -> str:
    for line in PAPER_FEED_ENV.read_text().splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        if key.strip() == "PAPER_FEED_TOKEN" and value.strip():
            return value.strip().strip('"').strip("'")
    raise RuntimeError(f"PAPER_FEED_TOKEN is missing from {PAPER_FEED_ENV}")


def _paper_feed_call(method: str, path: str, query: str, body: bytes | None,
                     timeout: float) -> tuple[int, bytes, str]:
    headers = {"Authorization": f"Bearer {_paper_feed_token()}"}
    if method == "POST":
        headers["Content-Type"] = "application/json"
        body = body or b"{}"
    else:
        body = None
    req = urllib.request.Request(f"{PAPER_FEED_URL}{path}" + (f"?{query}" if query else ""),
                                 data=body, method=method, headers=headers)
    try:
        with _DIRECT.open(req, timeout=timeout) as r:
            return r.status, r.read(), r.headers.get("Content-Type", "application/json")
    except urllib.error.HTTPError as e:
        return e.code, e.read(), e.headers.get("Content-Type", "application/json")


def _paper_feed_raw(path: str, query: str, body: bytes, content_type: str, timeout: float) -> tuple[int, bytes, str]:
    headers = {"Authorization": f"Bearer {_paper_feed_token()}", "Content-Type": content_type or "application/octet-stream"}
    req = urllib.request.Request(f"{PAPER_FEED_URL}{path}" + (f"?{query}" if query else ""),
                                 data=body, method="POST", headers=headers)
    try:
        with _DIRECT.open(req, timeout=timeout) as r:
            return r.status, r.read(), r.headers.get("Content-Type", "application/json")
    except urllib.error.HTTPError as e:
        return e.code, e.read(), e.headers.get("Content-Type", "application/json")


@app.api_route("/paper-feed/api/{name}", methods=["GET", "POST"], dependencies=[Depends(auth)])
async def paper_feed_proxy(name: str, request: Request):
    if name not in PAPER_FEED_ROUTES:
        return _err(404, f"unknown paper-feed route {name!r}")
    timeout = 190.0 if name == "add" else 60.0 if name == "attach" else 30.0
    try:
        if name == "attach":
            if request.method != "POST":
                return _err(405, "attach takes a POST with the PDF as the body")
            try:
                size = int(request.headers.get("content-length") or "")
            except ValueError:
                return _err(411, "attach needs a Content-Length")
            if size > ATTACH_MAX:
                return _err(413, f"the PDF is larger than {ATTACH_MAX // (1024 * 1024)} MB")
            body = await request.body()
            if len(body) > ATTACH_MAX:
                return _err(413, f"the PDF is larger than {ATTACH_MAX // (1024 * 1024)} MB")
            status, data, ctype = await asyncio.to_thread(
                _paper_feed_raw, f"/api/{name}", request.url.query, body, request.headers.get("content-type", ""), timeout)
            return Response(content=data, status_code=status, media_type=ctype)
        body = await request.body() if request.method == "POST" else None
        status, data, ctype = await asyncio.to_thread(
            _paper_feed_call, request.method, f"/api/{name}", request.url.query, body, timeout)
    except urllib.error.URLError as e:
        if isinstance(e.reason, TimeoutError):
            return _err(504, f"paper-feed did not answer within {timeout:.0f}s")
        return _err(502, f"paper-feed is not reachable at {PAPER_FEED_URL} ({e.reason}); "
                         "is paper-feed-api.service running?")
    except TimeoutError:
        return _err(504, f"paper-feed did not answer within {timeout:.0f}s")
    except (OSError, http.client.HTTPException, RuntimeError) as e:
        return _err(502, f"paper-feed failed: {type(e).__name__}: {e}")
    except Exception as e:
        return _err(500, f"paper-feed proxy error: {type(e).__name__}: {e}")
    return Response(content=data, status_code=status, media_type=ctype)


async def _paper_feed_health() -> dict:
    def call() -> dict:
        with _DIRECT.open(f"{PAPER_FEED_URL}/health", timeout=4) as r:
            return json.loads(r.read() or b"{}")

    try:
        return await asyncio.to_thread(call)
    except Exception as e:
        return {"ok": False, "error": f"{type(e).__name__}: {e}"}


async def _obsidian_running() -> bool:
    try:
        rc, _, _ = await _run("pgrep", "-f", OBSIDIAN_PATTERN)
    except OSError:
        return False
    return rc == 0


JOBS_DIR = Path(os.environ.get("XDG_STATE_HOME", Path.home() / ".local/state")) / "claude-bridge/jobs"
JOB_KEEP = 200
JOB_LIT_MAX = 2
JOB_TIMEOUT = float(os.environ.get("CLAUDE_BRIDGE_JOB_TIMEOUT", "3600"))
JOB_CANCEL_WAIT = 15.0
JOB_PROMPTS = {"lit": "/lit {}", "feed": "/feed {}", "paper": "/paper {}", "lens": "/lens {}", "health": "/health {}", "probe": "/probe {}"}
CATEGORIES_DIR = VAULT / "09. Research/_Categories"
BG_GRACE = float(os.environ.get("CLAUDE_BRIDGE_BG_GRACE", "60"))
JOB_ID = re.compile(r"^[0-9a-f]{12}$")
CITEKEY = re.compile(r"^[A-Za-z0-9_:-]+$")
MODEL_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._\[\]-]{0,63}$")
JOB_SYSTEM = ("You are running headless, started from Paper Desk in Obsidian. When you need the user's input, "
              "end your reply with the question alone on its last line, ending in a question mark; "
              "the user answers in the next message.")


# Where the paper pipeline's Claude memory is (the default vault's project). A job started from a
# routed vault runs in that vault's folder, so its log goes to Clay, but keeps this memory.
JOB_MEMORY = Path.home() / ".claude/projects" / re.sub(r"[^a-zA-Z0-9]", "-", str(VAULT)) / "memory"


class JobCancelled(RuntimeError):
    pass


class JobSession(Session):
    extra_env = {"CLAUDE_CODE_DISABLE_BACKGROUND_TASKS": "1"}

    def __init__(self, *args: Any, **kwargs: Any):
        super().__init__(*args, **kwargs)
        self.sent = False
        self.abort = False

    async def _turn_inner(self, blocks: list[dict], sink: asyncio.Queue | None) -> dict:
        line = json.dumps({"type": "user", "message": {"role": "user", "content": blocks}}).encode() + b"\n"
        for attempt in (1, 2):
            if self.abort:
                raise JobCancelled("cancelled before the prompt was sent")
            await self.ensure()
            assert self.proc and self.proc.stdin and self.proc.stdout
            if self.abort:
                raise JobCancelled("cancelled before the prompt was sent")
            try:
                self.proc.stdin.write(line)
                self.sent = True
                await self.proc.stdin.drain()
            except (BrokenPipeError, ConnectionResetError):
                self.sent = False
                await self.close()
                if attempt == 1:
                    continue
                raise ClaudeGone("claude stdin closed")
            background = False
            undelivered = 0
            last = None
            while True:
                try:
                    if last is not None:
                        raw = await asyncio.wait_for(self.proc.stdout.readline(), BG_GRACE)
                    else:
                        raw = await self.proc.stdout.readline()
                except asyncio.TimeoutError:
                    return last
                if not raw:
                    if last is not None:
                        return last
                    break
                if not raw.strip():
                    continue
                try:
                    event = json.loads(raw)
                except json.JSONDecodeError:
                    continue
                if sink:
                    await sink.put(event)
                et, sub = event.get("type"), event.get("subtype")
                if et == "system" and sub == "background_tasks_changed":
                    background = bool(event.get("tasks"))
                elif et == "system" and sub == "task_notification":
                    undelivered += 1
                elif et == "system" and sub == "init" and last is not None:
                    undelivered = 0
                if et == "result":
                    self.turns += 1
                    self.last_used = time.time()
                    if background or undelivered:
                        last = event
                        continue
                    return event
            stderr = " | ".join(self._stderr)
            await self.close()
            raise ClaudeGone("claude exited before returning a result: " + stderr)
        raise ClaudeGone("unreachable")


def _clip(value: Any, limit: int = 300) -> Any:
    if isinstance(value, str):
        return value if len(value) <= limit else value[:limit] + "…"
    if isinstance(value, dict):
        return {k: _clip(v, limit) for k, v in value.items()}
    if isinstance(value, list):
        return [_clip(v, limit) for v in value[:50]]
    return value


def _asks(text: str | None) -> bool:
    lines = [ln.strip() for ln in (text or "").splitlines() if ln.strip()]
    return bool(lines) and lines[-1].rstrip("*_` ").endswith("?")


def _merge(events: list[dict]) -> list[dict]:
    out: list[dict] = []
    for e in events:
        if out and e["event"] in ("delta", "thinking") and out[-1]["event"] == e["event"]:
            out[-1] = {"event": e["event"], "data": {"text": out[-1]["data"]["text"] + e["data"]["text"]}}
        else:
            out.append(e)
    return out


def _job_session(sid: str, home: Path, model: str | None) -> JobSession:
    """A job's conversation. It always runs on this machine (the skills need Zotero and the
    papers); `home` is the default vault, or the routed folder the job was started from."""
    dirs = [str(home)] + ([str(VAULT)] if home != VAULT else [])
    extra = (["--settings", json.dumps({"autoMemoryDirectory": str(JOB_MEMORY)})]
             if home != VAULT and JOB_MEMORY.is_dir() else [])
    return JobSession(sid, cwd=home, model=model, system=JOB_SYSTEM, add_dirs=dirs, extra_args=extra, tools=True)


class Job:
    def __init__(self, kind: str, arg: str, model: str | None, session: JobSession, *,
                 job_id: str | None = None, started: float | None = None):
        self.id = job_id or uuid.uuid4().hex[:12]
        self.kind, self.arg, self.model = kind, arg, model
        self.session = session
        self.status = "running"
        self.cancelling = False
        self.events: list[dict] = []
        self.result: dict | None = None
        self.error: str | None = None
        self.cost = 0.0
        self.cost_seen = 0.0
        self.started = started or time.time()
        self.finished: float | None = None
        self.task: asyncio.Task | None = None

    async def put(self, event: dict) -> None:
        self.session.last_used = time.time()
        t = event.get("type")
        if t == "stream_event":
            d = event.get("event", {}).get("delta", {})
            if d.get("type") == "text_delta":
                self.events.append({"event": "delta", "data": {"text": d.get("text", "")}})
            elif d.get("type") == "thinking_delta":
                self.events.append({"event": "thinking", "data": {"text": d.get("thinking", "")}})
        elif t == "assistant":
            for c in event.get("message", {}).get("content", []):
                if c.get("type") == "tool_use":
                    self.events.append({"event": "tool",
                                        "data": {"name": c.get("name"), "input": _clip(c.get("input"))}})
        elif t == "rate_limit_event":
            self.events.append({"event": "rate_limit", "data": event.get("rate_limit_info") or {}})

    def record(self) -> dict:
        res = self.result or {}
        return {"id": self.id, "kind": self.kind, "arg": self.arg, "model": self.model, "status": self.status,
                "cancelling": self.cancelling, "session_id": self.session.id, "cwd": str(self.session.cwd),
                "started": self.started,
                "finished": self.finished, "cost_usd": round(self.cost, 6), "cost_seen": self.cost_seen,
                "duration_ms": res.get("duration_ms"), "num_turns": res.get("num_turns"),
                "result_head": " ".join(str(res.get("result") or "").split())[:200],
                "result": self.result, "error": self.error}


JOBS: dict[str, Job] = {}
JOB_RECORDS: dict[str, dict] | None = None
JOB_CANCELS: dict[str, asyncio.Task] = {}


def _write_record(rec: dict) -> None:
    JOBS_DIR.mkdir(parents=True, exist_ok=True)
    tmp = JOBS_DIR / f".{rec['id']}.tmp"
    tmp.write_text(json.dumps(rec))
    tmp.replace(JOBS_DIR / f"{rec['id']}.json")


def _records() -> dict[str, dict]:
    global JOB_RECORDS
    if JOB_RECORDS is None:
        recs: dict[str, dict] = {}
        for p in sorted(JOBS_DIR.glob("*.json")) if JOBS_DIR.is_dir() else []:
            try:
                rec = json.loads(p.read_text())
            except (OSError, ValueError):
                continue
            if not isinstance(rec, dict) or not JOB_ID.fullmatch(str(rec.get("id", ""))):
                continue
            if rec.get("status") == "running" and rec["id"] not in JOBS:
                rec.update(status="error", cancelling=False, error="interrupted by a bridge restart",
                           finished=rec.get("finished") or p.stat().st_mtime)
                with suppress(OSError):
                    _write_record(rec)
            recs[rec["id"]] = rec
        JOB_RECORDS = recs
    return JOB_RECORDS


def _prune_jobs() -> None:
    recs = _records()
    for rec in sorted(recs.values(), key=lambda r: r.get("started") or 0)[:max(0, len(recs) - JOB_KEEP)]:
        live = JOBS.get(rec["id"])
        if live and live.status == "running":
            continue
        recs.pop(rec["id"], None)
        JOBS.pop(rec["id"], None)
        with suppress(OSError):
            (JOBS_DIR / f"{rec['id']}.json").unlink()


def _save_job(job: Job) -> None:
    rec = job.record()
    _records()[job.id] = rec
    try:
        _write_record(rec)
    except OSError as e:
        print(f"  job! could not save {job.id}: {e}", flush=True)
    _prune_jobs()


def _take_slot(keep: Session | None = None) -> tuple[bool, Session | None]:
    if len(SESSIONS) < MAX_SESSIONS:
        return True, None
    busy = {j.session.id for j in JOBS.values() if j.status == "running"}
    idle = [s for s in SESSIONS.values()
            if s is not keep and s.id not in busy and not s.lock.locked()]
    if not idle:
        return False, None
    victim = min(idle, key=lambda s: s.last_used)
    SESSIONS.pop(victim.id, None)
    return True, victim


async def _heartbeat(session: Session) -> None:
    while True:
        session.last_used = time.time()
        await asyncio.sleep(5)


async def _job_turn(job: Job, text: str, victim: Session | None) -> None:
    s = job.session
    status, error, result = "error", None, None
    beat = asyncio.create_task(_heartbeat(s))
    try:
        if victim is not None:
            await victim.close()
        event = await s.turn([{"type": "text", "text": text}], timeout=JOB_TIMEOUT, sink=job)
        reported = float(event.get("total_cost_usd") or 0)
        if reported > 0:
            job.cost += reported - job.cost_seen if reported >= job.cost_seen else reported
            job.cost_seen = reported
        s.cost = job.cost
        result = _shape(s, event)
        if event.get("is_error"):
            status = "cancelled" if job.cancelling else "error"
            if not job.cancelling:
                error = str(result.get("result") or event.get("subtype") or "claude reported an error")
        else:
            status = "waiting_reply" if _asks(result.get("result")) else "done"
    except JobCancelled:
        status = "cancelled"
    except asyncio.CancelledError:
        if (task := asyncio.current_task()) is not None:
            task.uncancel()
        status = "cancelled" if job.cancelling else "error"
        error = None if job.cancelling else "the job was stopped (bridge shutting down?)"
    except HTTPException as e:
        status, error = ("cancelled", None) if job.cancelling else ("error", str(e.detail))
    except Exception as e:
        status, error = ("cancelled", None) if job.cancelling else ("error", f"{type(e).__name__}: {e}")
    finally:
        beat.cancel()
    if result is not None:
        job.events.append({"event": "result", "data": result})
        job.result = result
    if error:
        job.events.append({"event": "error", "data": {"detail": error}})
    job.status, job.error, job.cancelling = status, error, False
    job.finished = time.time()
    job.task = None
    _save_job(job)
    print(f"  job< {job.id} {status} cost={job.cost:.4f}", flush=True)
    if status == "cancelled":
        if SESSIONS.get(s.id) is s:
            SESSIONS.pop(s.id, None)
        await s.close()


async def _cancel_job(job: Job) -> None:
    s, task = job.session, job.task
    try:
        if not s.sent:
            s.abort = True
        elif (proc := s.proc) and proc.returncode is None and proc.stdin and not proc.stdin.is_closing():
            line = {"type": "control_request", "request_id": f"req_{job.id}_{secrets.token_hex(4)}",
                    "request": {"subtype": "interrupt"}}
            with suppress(BrokenPipeError, ConnectionResetError):
                proc.stdin.write(json.dumps(line).encode() + b"\n")
                await proc.stdin.drain()
        if task is None:
            return
        try:
            await asyncio.wait_for(asyncio.shield(task), JOB_CANCEL_WAIT)
            return
        except asyncio.TimeoutError:
            pass
        task.cancel()
        if (proc := s.proc) and proc.returncode is None:
            with suppress(ProcessLookupError):
                proc.kill()
        with suppress(Exception, asyncio.CancelledError):
            await asyncio.wait_for(asyncio.shield(task), 5)
        if SESSIONS.get(s.id) is s:
            SESSIONS.pop(s.id, None)
        await s.close()
    except Exception as e:
        print(f"  job! cancel {job.id} failed: {type(e).__name__}: {e}", flush=True)
    finally:
        JOB_CANCELS.pop(job.id, None)


def _rehydrate(job_id: str) -> Job | None:
    rec = _records().get(job_id)
    if not rec or rec.get("status") not in ("waiting_reply", "done") or not rec.get("session_id"):
        return None
    s = SESSIONS.get(rec["session_id"])
    if not isinstance(s, JobSession):
        home = Path(rec.get("cwd") or VAULT)
        s = _job_session(rec["session_id"], home if home.is_dir() else VAULT, rec.get("model"))
        s.turns = 1
    job = Job(rec["kind"], rec["arg"], rec.get("model"), s, job_id=job_id, started=rec.get("started"))
    job.status, job.result, job.finished = rec["status"], rec.get("result"), rec.get("finished")
    job.cost, job.cost_seen = float(rec.get("cost_usd") or 0), float(rec.get("cost_seen") or 0)
    JOBS[job_id] = job
    return job


class JobIn(BaseModel):
    kind: str
    arg: str = ""
    model: str | None = None
    workspace: str | None = Field(default=None, description=(
        "the Obsidian vault the job was started from. A job from a routed vault runs in that "
        "vault's folder (still on this machine), so its conversation is mirrored to Clay."))
    cwd: str | None = Field(default=None, description="same, as a folder; used only when it is inside a route")


class ReplyIn(BaseModel):
    text: str


@app.post("/jobs", dependencies=[Depends(auth)])
async def start_job(body: JobIn):
    try:
        kind = body.kind.strip()
        if kind not in JOB_PROMPTS:
            return _err(400, f"kind must be one of {', '.join(JOB_PROMPTS)}")
        if kind == "lit":
            arg = body.arg.strip()
            if not CITEKEY.fullmatch(arg):
                return _err(400, "lit needs a citekey (letters, digits, _ : -) or 'inbox'")
        elif kind == "lens":
            arg = body.arg.replace("\r\n", "\n").strip()
            if not 1 <= len(arg) <= 4000:
                return _err(400, "lens needs 1-4000 characters: a category name, a newline, then the instruction")
            first = arg.split("\n", 1)[0].strip()
            if (not first or "/" in first or first.startswith(".") or (first.startswith("_") and first not in ("_Base", "_Classifier"))
                    or not (CATEGORIES_DIR / f"{first}.md").is_file()):
                return _err(400, f"the first line must be the name of a category file in _Categories ({first!r} is not)")
        elif kind == "probe":
            arg = body.arg.replace("\r\n", "\n").strip()
            if not CITEKEY.fullmatch(arg.split("\n", 1)[0].strip()) or len(arg) > 4000:
                return _err(400, "probe needs a citekey on the first line, then your question (under 4000 characters)")
        else:
            arg = " ".join(body.arg.split())
            if not 1 <= len(arg) <= 2000:
                return _err(400, f"{kind} needs 1-2000 characters of text")
        model = (body.model or "").strip() or None
        if model and not MODEL_ID.fullmatch(model):
            return _err(400, f"bad model id {model!r}")
        running = [j for j in JOBS.values() if j.status == "running"]
        if kind == "lit":
            same = next((j for j in JOBS.values() if j.kind == "lit" and j.arg == arg
                         and j.status in ("running", "waiting_reply")), None)
            if same:
                return _err(409, f"a LIT job for {arg} is already {same.status.replace('_', ' ')} ({same.id})")
            if sum(1 for j in running if j.kind == "lit") >= JOB_LIT_MAX:
                return _err(429, f"{JOB_LIT_MAX} LIT jobs are already running; wait for one to finish")
        if kind == "lens":
            first = arg.split("\n", 1)[0].strip()
            same = next((j for j in JOBS.values() if j.kind == "lens" and j.arg.split("\n", 1)[0].strip() == first
                         and j.status in ("running", "waiting_reply")), None)
            if same:
                return _err(409, f"a lens job for {first} is already {same.status.replace('_', ' ')} ({same.id})")
        if len(running) >= MAX_SESSIONS - 2:
            return _err(503, f"{len(running)} jobs are already running; try again shortly")
        ok, victim = _take_slot()
        if not ok:
            return _err(503, f"all {MAX_SESSIONS} bridge sessions are busy; try again shortly")
        home = origin_dir(body.cwd or None, body.workspace or None) or VAULT
        session = _job_session(str(uuid.uuid4()), home, model)
        SESSIONS[session.id] = session
        job = Job(kind, arg, model, session)
        JOBS[job.id] = job
        job.events.append({"event": "session", "data": {"session_id": session.id}})
        job.task = asyncio.create_task(_job_turn(job, JOB_PROMPTS[kind].format(arg), victim))
        _save_job(job)
        print(f"  job> {job.id} {kind} {arg[:80]!r} session={session.id[:8]} model={model or '-'}"
              + (f" in={home}" if home != VAULT else ""), flush=True)
        return {"job_id": job.id, "session_id": session.id}
    except Exception as e:
        return _err(500, f"could not start the job: {type(e).__name__}: {e}")


@app.get("/jobs", dependencies=[Depends(auth)])
async def list_jobs(limit: int = 20):
    try:
        limit = max(1, min(limit, JOB_KEEP))
        recs = {**_records(), **{j.id: j.record() for j in JOBS.values()}}
        newest = sorted(recs.values(), key=lambda r: r.get("started") or 0, reverse=True)[:limit]
        return {"jobs": [{k: v for k, v in r.items() if k != "result"} for r in newest]}
    except Exception as e:
        return _err(500, f"could not list jobs: {type(e).__name__}: {e}")


@app.get("/jobs/{job_id}", dependencies=[Depends(auth)])
async def job_detail(job_id: str, after: int = 0):
    try:
        if not JOB_ID.fullmatch(job_id):
            return _err(404, "no such job")
        job = JOBS.get(job_id)
        if job is None:
            rec = _records().get(job_id)
            if not rec:
                return _err(404, "no such job")
            return {**rec, "events": [], "next": 0, "live": False, "reset": False}
        after = max(0, after)
        reset = after > len(job.events)
        return {**job.record(), "events": _merge(job.events[0 if reset else after:]), "next": len(job.events),
                "live": True, "reset": reset}
    except Exception as e:
        return _err(500, f"could not read the job: {type(e).__name__}: {e}")


@app.post("/jobs/{job_id}/reply", dependencies=[Depends(auth)])
async def reply_job(job_id: str, body: ReplyIn):
    try:
        if not JOB_ID.fullmatch(job_id):
            return _err(404, "no such job")
        text = body.text.strip()
        if not 1 <= len(text) <= 4000:
            return _err(400, "a reply needs 1-4000 characters")
        job = JOBS.get(job_id) or _rehydrate(job_id)
        if job is None:
            rec = _records().get(job_id)
            return _err(409 if rec else 404, f"job is {rec['status']}" if rec else "no such job")
        if job.status not in ("waiting_reply", "done"):
            return _err(409, f"job is {job.status.replace('_', ' ')}; replies are taken when it is "
                             "waiting for a reply or done")
        if sum(1 for j in JOBS.values() if j.status == "running") >= MAX_SESSIONS - 2:
            return _err(503, "too many jobs are running; try again shortly")
        victim = None
        if SESSIONS.get(job.session.id) is not job.session:
            ok, victim = _take_slot(keep=job.session)
            if not ok:
                return _err(503, f"all {MAX_SESSIONS} bridge sessions are busy; try again shortly")
            displaced = SESSIONS.pop(job.session.id, None)
            if displaced is not None and displaced is not job.session:
                asyncio.create_task(displaced.close())
            SESSIONS[job.session.id] = job.session
        job.status, job.result, job.error, job.finished, job.cancelling = "running", None, None, None, False
        job.session.sent = job.session.abort = False
        job.events.append({"event": "reply", "data": {"text": text}})
        job.task = asyncio.create_task(_job_turn(job, text, victim))
        _save_job(job)
        return {"ok": True, "status": job.status}
    except Exception as e:
        return _err(500, f"could not send the reply: {type(e).__name__}: {e}")


@app.delete("/jobs/{job_id}", dependencies=[Depends(auth)])
async def cancel_job(job_id: str):
    try:
        job = JOBS.get(job_id) if JOB_ID.fullmatch(job_id) else None
        if job is None:
            rec = _records().get(job_id) if JOB_ID.fullmatch(job_id) else None
            return _err(409 if rec else 404, f"job is {rec['status']}" if rec else "no such job")
        if job.status == "waiting_reply":
            job.status, job.finished = "cancelled", time.time()
            _save_job(job)
            if SESSIONS.get(job.session.id) is job.session:
                SESSIONS.pop(job.session.id, None)
            asyncio.create_task(job.session.close())
            return {"ok": True, "status": job.status, "cancelling": False}
        if job.status != "running":
            return _err(409, f"job is {job.status}")
        if not job.cancelling:
            job.cancelling = True
            _save_job(job)
            JOB_CANCELS[job.id] = asyncio.create_task(_cancel_job(job))
        return {"ok": True, "status": job.status, "cancelling": True}
    except Exception as e:
        return _err(500, f"could not cancel the job: {type(e).__name__}: {e}")


@app.get("/token")
async def token_for_obsidian(request: Request):
    """Hand the token to Obsidian so it never has to be written into the (git-synced) vault.

    Only Obsidian's own origin is served. A web page on any other origin cannot read
    this response — CORS blocks it — and a non-browser process on this machine already
    runs as you, so it gains nothing it did not already have.
    """
    if request.headers.get("origin") not in ALLOWED_ORIGINS:
        raise HTTPException(403, "this endpoint is for the Obsidian renderer only")
    return {"token": TOKEN}


@app.get("/health")
async def health():
    pf, obsidian = await asyncio.gather(_paper_feed_health(), _obsidian_running(), return_exceptions=True)
    return {"ok": True, "claude": CLAUDE_BIN, "cwd": str(VAULT), "sessions": len(SESSIONS),
            "paper_feed": pf if isinstance(pf, dict) else {"ok": False, "error": str(pf)},
            "obsidian": obsidian is True}


@app.get("/console", response_class=HTMLResponse)
async def console(token: str = ""):
    if not secrets.compare_digest(token, TOKEN):
        return HTMLResponse("<h3>append ?token=… (see server startup output)</h3>", status_code=401)
    return (Path(__file__).parent / "console.html").read_text().replace("__TOKEN__", TOKEN)


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(app, host=HOST, port=PORT, log_level="info")
