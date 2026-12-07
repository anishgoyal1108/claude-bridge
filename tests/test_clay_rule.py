"""Every prompt from a routed vault ends up in Clay: bridge-side tests with a fake claude and a fake ssh.

    ~/claude-bridge/.venv/bin/python ~/claude-bridge/tests/test_clay_rule.py     (BRIDGE_SRC=<dir> tests a copy)

Nothing real is touched: HOME, the routes file, the job records and the "server" are in a temp folder.
bin/claude echoes each turn and keeps a log the way Claude Code does; bin/ssh plays the Clay server, up,
down (timeout), down-fast (no route) or dying mid-turn.
"""
import asyncio, json, os, re, sys, tempfile, time
from pathlib import Path

T = Path(__file__).resolve().parent
H = Path(tempfile.mkdtemp(prefix="bridge-clay-")) / "home"
RV, MV = H / "Documents/Research Vault", H / "Documents/Main Vault"
for d in (RV / "sub", MV, H / ".config/claude-bridge", H / "state", H / "remote"):
    d.mkdir(parents=True, exist_ok=True)
CALLS, SSH = H.parent / "calls.jsonl", H.parent / "ssh-state"
REMOTE = "/srv/example-vault"
(H / ".config/claude-bridge/clay-routes.json").write_text(json.dumps({
    "hosts": {"c11": {"ssh": "c11", "command": "/bin/bridge-claude"}},
    "routes": [{"name": "research-vault", "local": str(RV), "host": "c11", "remote": REMOTE, "workspaces": ["Research Vault"]}]}))
os.environ.update(CLAUDE_BRIDGE_ENABLE_CLAY="1", HOME=str(H), XDG_CONFIG_HOME=str(H / ".config"), XDG_STATE_HOME=str(H / "state"),
                  CLAUDE_BRIDGE_BIN=str(T / "bin/claude"), CLAUDE_BRIDGE_CWD=str(MV), PATH=f"{T / 'bin'}:{os.environ['PATH']}",
                  FAKE_CALLS=str(CALLS), FAKE_SSH_STATE=str(SSH), FAKE_HOME_REMOTE=str(H / "remote"), CLAUDE_BRIDGE_CLAY_RETRY="3600")
os.environ.pop("CLAUDE_BRIDGE_CLAY_ROUTES", None)
BRIDGE = os.environ.get("BRIDGE_SRC", str(T.parent))
sys.path.insert(0, BRIDGE); os.chdir(BRIDGE)
import server  # noqa: E402
from fastapi import HTTPException  # noqa: E402

FAILS = []
def check(label, cond, extra=""):
    print(("PASS " if cond else "FAIL ") + label + (f"  [{extra}]" if not cond else ""))
    if not cond: FAILS.append(label)
def calls(): return [json.loads(x) for x in CALLS.read_text().splitlines()] if CALLS.exists() else []
def reset(state="up"):
    SSH.write_text(state); CALLS.write_text(""); server._CLAY_DOWN.clear()
def enc(p): return re.sub(r"[^a-zA-Z0-9]", "-", str(p))
def log_of(sid, folder, home=H): return home / ".claude/projects" / enc(folder) / f"{sid}.jsonl"
B = lambda t: [{"type": "text", "text": t}]
async def turn(s, t): return (await s.turn(B(t), timeout=20))["result"]
async def drop(s):
    await s.close(); server.SESSIONS.pop(s.id, None)

class Req:  # the little of starlette's Request the shims use
    def __init__(self, body, headers=None, chat_only=False):
        self._b, self.headers = body, headers or {}
        self.state = type("S", (), {"chat_only": chat_only})()
    async def json(self): return self._b

async def main():
    # ---- with tools, server up: on the server, as before
    reset("up")
    s = await server.get_session(None, workspace="Research Vault")
    r = await turn(s, "hello")
    check("tools + workspace, server up: runs on the server", isinstance(s, server.RemoteSession) and r == f"remote|{REMOTE}|hello" and not s.local_mode, r)
    check("  nothing ran here", all(c["where"] != "local" for c in calls()))
    await drop(s)

    # ---- with tools, server down: runs here in the vault folder, log is the vault's
    for state in ("down", "down-fast"):
        reset(state)
        s = await server.get_session(None, workspace="Research Vault", add_dirs=[str(RV / "sub"), "/somewhere/else"])
        r = await turn(s, "offline")
        check(f"tools + workspace, server {state}: runs here in the routed folder", r == f"local|{RV}|offline" and s.local_mode, r)
        check("  its log is filed under the routed folder (what clay-session-sync sends)", log_of(s.id, RV).exists())
        local = [c for c in calls() if c["where"] == "local"]
        check("  --add-dir folders are this machine's, routed ones only", local and local[-1]["argv"].count("--add-dir") == 1 and str(RV / "sub") in local[-1]["argv"], str(local[-1]["argv"]) if local else "")
        check("  info says where it runs", s.info()["running"].startswith("here") and s.info()["local_cwd"] == str(RV))
        n = len([c for c in calls() if c["where"] == "ssh"])
        r = await turn(s, "again")
        check("  next turn stays here, no new connection attempt", r == f"local|{RV}|again" and len([c for c in calls() if c["where"] == "ssh"]) == n, r)
        # a second new conversation right after the failure does not wait for the timeout again
        s2 = await server.get_session(None, workspace="Research Vault")
        r = await turn(s2, "second")
        check("  another new conversation starts here at once (server just failed)", r == f"local|{RV}|second" and len([c for c in calls() if c["where"] == "ssh"]) == n, r)
        await drop(s2)

        # server back, but the turns said here are not on the server yet: stay here
        SSH.write_text("up"); server._CLAY_DOWN.clear(); await s.close()
        r = await turn(s, "still here")
        check("  server back but not yet mirrored: stays here", r == f"local|{RV}|still here" and s.local_mode, r)
        # clay-session-sync has sent everything: back to the server
        st = H / "state/clay-session-sync/state.json"; st.parent.mkdir(parents=True, exist_ok=True)
        lp = log_of(s.id, RV)
        st.write_text(json.dumps({"sessions": {s.id: {"route": "research-vault", "local": str(lp), "lsize": lp.stat().st_size, "rsize": 1}}}))
        await s.close()
        r = await turn(s, "back")
        check("  mirrored and server up: goes back to the server", r == f"remote|{REMOTE}|back" and not s.local_mode, r)
        await drop(s); st.unlink()

    # ---- a conversation with a past and no copy here, server down: an honest 503
    reset("down")
    s = await server.get_session("aaaaaaaa-0000-4000-8000-000000000001", cwd=str(RV))
    try:
        await turn(s, "x"); check("no local copy + server down: 503", False)
    except HTTPException as e:
        check("no local copy + server down: 503 that says so", e.status_code == 503 and "no copy on this machine" in str(e.detail), str(e.detail))
    check("  and nothing ran here", all(c["where"] != "local" for c in calls()))
    await drop(s)

    # ---- the connection drops mid-turn: not repeated here
    reset("die-midturn")
    s = await server.get_session(None, workspace="Research Vault")
    try:
        await turn(s, "x"); check("mid-turn drop: 503", False)
    except HTTPException as e:
        check("mid-turn drop: 503, turn not repeated here", e.status_code == 503 and "mid-turn" in str(e.detail) and all(c["where"] != "local" for c in calls()), str(e.detail))
    await drop(s)

    # ---- no tools: runs here, in the routed folder (was: the default vault)
    reset("up")
    s = await server.get_session(None, workspace="Research Vault", tools=False, system="json only")
    r = await turn(s, "live check")
    check("tool-free + workspace: runs here in the routed folder", type(s) is server.Session and r == f"local|{RV}|live check", r)
    check("  log under the routed folder; server never contacted", log_of(s.id, RV).exists() and all(c["where"] != "ssh" for c in calls()))
    sid = s.id; await drop(s)
    s = await server.get_session(sid, tools=False)
    r = await turn(s, "follow-up")
    check("  follow-up by id after a bridge restart: same folder, resumed", r == f"local|{RV}|follow-up" and "--resume" in calls()[-1]["argv"], r)
    await drop(s)
    s = await server.get_session(None, tools=False)
    r = await turn(s, "plain")
    check("tool-free, no workspace: default vault, as before", r == f"local|{MV}|plain", r)
    await drop(s)
    s = await server.get_session(None, workspace="Some Other Vault")
    r = await turn(s, "plain")
    check("tools, unrouted workspace: default vault, as before", type(s) is server.Session and r == f"local|{MV}|plain", r)
    await drop(s)

    # ---- Paper Desk jobs
    reset("up")
    (server.JOB_MEMORY).mkdir(parents=True, exist_ok=True)
    out = await server.start_job(server.JobIn(kind="probe", arg="scellier2017equilibrium\nwhy two phases?", workspace="Research Vault"))
    job = server.JOBS[out["job_id"]]
    await job.task
    c = [x for x in calls() if x["where"] == "local"][-1]
    check("job from the routed vault: runs here in that vault's folder", job.status in ("done", "waiting_reply") and c["cwd"] == str(RV) and all(x["where"] != "ssh" for x in calls()), f"{job.status} {job.error} {c['cwd']}")
    check("  both vaults readable, default vault's memory kept", [c["argv"][i + 1] for i, v in enumerate(c["argv"]) if v == "--add-dir"] == [str(RV), str(MV)] and "--settings" in c["argv"] and str(server.JOB_MEMORY) in c["argv"][c["argv"].index("--settings") + 1], str(c["argv"]))
    check("  log under the routed folder", log_of(job.session.id, RV).exists())
    check("  the job record remembers the folder", job.record()["cwd"] == str(RV) and json.loads((server.JOBS_DIR / f"{job.id}.json").read_text())["cwd"] == str(RV))
    jid, jsid = job.id, job.session.id
    await job.session.close(); server.JOBS.pop(jid); server.SESSIONS.pop(jsid, None)
    again = server._rehydrate(jid)
    check("  a reply after a bridge restart resumes in the same folder", again is not None and again.session.cwd == RV and again.session.id == jsid and "--settings" in again.session.extra_args)
    server.JOBS.pop(jid, None)
    out = await server.start_job(server.JobIn(kind="probe", arg="scellier2017equilibrium\nq"))
    job = server.JOBS[out["job_id"]]; await job.task
    c = [x for x in calls() if x["where"] == "local"][-1]
    check("job without a workspace: default vault, same arguments as before", c["cwd"] == str(MV) and "--settings" not in c["argv"] and [c["argv"][i + 1] for i, v in enumerate(c["argv"]) if v == "--add-dir"] == [str(MV)], str(c["argv"]))
    await job.session.close(); server.JOBS.pop(job.id); server.SESSIONS.pop(job.session.id, None)
    out = await server.start_job(server.JobIn(kind="probe", arg="scellier2017equilibrium\nq", cwd="/etc"))
    job = server.JOBS[out["job_id"]]; await job.task
    check("job with a cwd outside every route: ignored, default vault", [x for x in calls() if x["where"] == "local"][-1]["cwd"] == str(MV))
    await job.session.close(); server.JOBS.pop(job.id); server.SESSIONS.pop(job.session.id, None)

    # ---- API shims
    reset("up")
    before = set((H / ".claude/projects" / enc(RV)).glob("*.jsonl"))
    msg = {"model": "claude-sonnet-5", "messages": [{"role": "user", "content": "draw a ring"}]}
    r = await server.anthropic_messages(Req(msg), workspace="Research Vault")
    c = calls()[-1]
    new = set((H / ".claude/projects" / enc(RV)).glob("*.jsonl")) - before
    check("shim /w/Research Vault/v1/messages: runs in the routed folder and keeps its log", c["cwd"] == str(RV) and "--no-session-persistence" not in c["argv"] and len(new) == 1 and json.loads(r.body)["content"][0]["text"].endswith("draw a ring"), str(c))
    r = await server.anthropic_messages(Req({**msg, "workspace": "Research Vault"}))
    check("shim with workspace in the body: same", calls()[-1]["cwd"] == str(RV) and "--no-session-persistence" not in calls()[-1]["argv"])
    r = await server.openai_chat_completions(Req(msg, headers={"x-bridge-workspace": "Research Vault"}))
    check("shim with X-Bridge-Workspace header (chat completions): same", calls()[-1]["cwd"] == str(RV) and "--no-session-persistence" not in calls()[-1]["argv"])
    r = await server.anthropic_messages(Req(msg))
    check("shim without a workspace: default vault, no log, as before", calls()[-1]["cwd"] == str(MV) and "--no-session-persistence" in calls()[-1]["argv"])
    paths = {r.path for r in server.app.routes}
    check("routes registered", {"/w/{workspace}/v1/messages", "/w/{workspace}/v1/chat/completions", "/w/{workspace}/v1/models", "/v1/messages"} <= paths)

    print("\nFAILED:" if FAILS else "\nALL PASSED", FAILS if FAILS else "")
    sys.exit(1 if FAILS else 0)

asyncio.run(main())
