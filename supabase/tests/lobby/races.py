"""Opt-in W05 concurrency check. Run against the disposable local stack only.

Usage: python3 supabase/tests/lobby/races.py [path/to/supabase]
Each race uses separate database connections. A third connection holds the
lobby row until both contenders are waiting, so the overlap is certain.
No secrets or account identifiers are printed. No hosted URL is accepted.
"""
import json
import pathlib
import re
import secrets
import shutil
import subprocess
import sys
import time
import tomllib
import urllib.error
import urllib.request
import uuid

CLI = [sys.argv[1]] if len(sys.argv) > 1 else [shutil.which("npx"), "--no-install", "supabase"]
HERE = pathlib.Path(__file__).resolve().parent
CONFIG = tomllib.loads((HERE.parents[1] / "config.toml").read_text(encoding="utf-8"))
BASE = f"http://127.0.0.1:{CONFIG['api']['port']}"
DB = ["docker", "exec", "-i", f"supabase_db_{CONFIG['project_id']}",
      "psql", "-U", "postgres", "-d", "postgres", "-XqAt", "-v", "ON_ERROR_STOP=1"]
HTTP = urllib.request.build_opener(urllib.request.ProxyHandler({}))
SETTINGS = {"center": {"lat": 0, "lng": 0}, "startRadiusM": 200, "shrinkPct": 15, "catchM": 25,
            "taggerCount": 1, "roundSeconds": [30, 45]}
W06 = ["game.wire_time(timestamptz)", "game.reply(uuid,uuid,timestamptz,text,bigint)",
       "game.advance(uuid,timestamptz)", "game.cancel(uuid,timestamptz,text)"]
guests = []


def expect(ok, label):
    if not ok:
        raise RuntimeError(label)


def query(sql):
    result = subprocess.run(DB, input=sql, text=True, encoding="utf-8", capture_output=True, timeout=30)
    if result.returncode:
        raise RuntimeError("Local SQL probe failed. Verify a fresh local migration and Docker.")
    return result.stdout.strip()


def guest():
    actor = uuid.uuid4()
    query(f"insert into auth.users(id,is_anonymous) values ('{actor}',true);")
    guests.append(actor)
    return actor


def invite():
    return {"inviteToken": secrets.token_hex(16),
            "joinCode": "".join(secrets.choice("ABCDEFGHJKLMNPQRSTUVWXYZ23456789") for _ in range(8))}


def command(actor, rpc, /, **fields):
    """One API call as its own transaction, with the role and claims of a guest."""
    body = json.dumps({"requestId": str(uuid.uuid4()), **fields}).replace("'", "''")
    claims = json.dumps({"sub": str(actor), "is_anonymous": True})
    return f"""begin; set local statement_timeout = '15s'; set local request.jwt.claims = '{claims}';
      set local role authenticated; select api.{rpc}('{body}'); commit;\n"""


def call(actor, rpc, /, **fields):
    return json.loads(query(command(actor, rpc, **fields)))


def lobby(size=1):
    leader, material = guest(), invite()
    reply = call(leader, "create_lobby_v1", name="Leader", settings=SETTINGS, **material)
    expect(reply["ok"], "Could not create a lobby")
    lobby_id = reply["snapshot"]["lobbyId"]
    if size > 1:
        fillers = [uuid.uuid4() for _ in range(size - 1)]
        guests.extend(fillers)
        rows = ",".join(f"('{actor}'::uuid,{i})" for i, actor in enumerate(fillers))
        query(f"""begin; insert into auth.users(id,is_anonymous) select a,true from (values {rows}) v(a,i);
          insert into game.guest_activity(guest_id) select a from (values {rows}) v(a,i);
          insert into game.members(lobby_id,guest_id,nickname)
            select '{lobby_id}',a,'Filler '||i from (values {rows}) v(a,i); commit;""")
    return leader, lobby_id, material


def connect():
    return subprocess.Popen(DB, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, encoding="utf-8")


def race(lobby_ids, *commands):
    """Queue the commands in order behind a held lobby lock, then release it."""
    tag = "w05-" + secrets.token_hex(4)
    ids = ",".join(f"'{i}'" for i in lobby_ids)
    holder, contenders = connect(), []
    try:
        holder.stdin.write(f"begin; select count(*) from (select 1 from game.lobbies where id in ({ids}) for update) l;\n")
        holder.stdin.flush()
        expect(holder.stdout.readline().strip() == str(len(lobby_ids)), "Lobby row missing")
        for i, sql in enumerate(commands, 1):
            session = connect()
            contenders.append(session)
            session.stdin.write(f"set application_name = '{tag}';\n{sql}")
            session.stdin.close()
            for _ in range(50):
                if query(f"""select count(*) from pg_stat_activity
                    where application_name='{tag}' and wait_event_type='Lock';""") == str(i):
                    break
                time.sleep(0.1)
            else:
                raise RuntimeError("Contender did not wait for the lobby")
        holder.stdin.write("commit;\n")
        holder.stdin.close()
        replies = []
        for session in contenders:
            output = session.stdout.read()
            expect(session.wait(timeout=20) == 0, "A contender failed instead of answering")
            replies.append(json.loads(output))
        return replies
    finally:
        for session in (holder, *contenders):
            if session.poll() is None:
                session.terminate()
            session.wait(timeout=5)


def codes(replies):
    return [reply.get("code", "OK") for reply in replies]


def members(lobby_id):
    return int(query(f"select count(*) from game.members where lobby_id='{lobby_id}';"))


def check_last_seat():
    _, lobby_id, material = lobby(19)
    token = {"inviteToken": material["inviteToken"]}
    replies = race([lobby_id], *(command(guest(), "join_lobby_v1", name=name, **token) for name in ("One", "Two")))
    expect(codes(replies) == ["OK", "CAPACITY_REACHED"], f"Seat 20 race gave {codes(replies)}")
    expect(members(lobby_id) == 20, "More than 20 members")


def check_joins():
    _, lobby_id, material = lobby()
    code = {"joinCode": material["joinCode"]}
    actor, request = guest(), str(uuid.uuid4())
    replies = race([lobby_id], *(command(actor, "join_lobby_v1", name="Same", **code) for _ in range(2)))
    expect(codes(replies) == ["OK", "OK"], f"Duplicate joins gave {codes(replies)}")
    expect(len({reply["snapshot"]["selfSeatId"] for reply in replies}) == 1 and members(lobby_id) == 2,
           "One guest took two seats")
    actor = guest()
    replies = race([lobby_id], *(command(actor, "join_lobby_v1", name="Retry", requestId=request, **code) for _ in range(2)))
    expect(codes(replies) == ["OK", "OK"] and members(lobby_id) == 3, "A concurrent retry was not idempotent")
    replies = race([lobby_id], *(command(guest(), "join_lobby_v1", name=name, **code) for name in ("Twin", "tWIN")))
    expect(codes(replies) == ["OK", "NAME_TAKEN"] and members(lobby_id) == 4, f"Name race gave {codes(replies)}")


def check_settings():
    for first in ("settings", "ready"):
        leader, lobby_id, _ = lobby(3)
        common = {"lobbyId": lobby_id, "settingsVersion": 1}
        now = time.time() + 1
        fix = {"fixId": str(uuid.uuid4()), "lat": 0, "lng": 0, "accuracyM": 5,
               "capturedAt": time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime(now))}
        pair = {
            "settings": command(leader, "manage_lobby_v1", action="replace_settings",
                                settings={**SETTINGS, "dispersalSeconds": 60}, **common),
            "ready": command(guests[-1], "set_ready_v1", ready=True, fix=fix, **common),
        }
        replies = race([lobby_id], pair.pop(first), *pair.values())
        wanted = ["OK", "STALE_VERSION"] if first == "settings" else ["OK", "OK"]
        expect(codes(replies) == wanted, f"Settings and readiness, {first} first, gave {codes(replies)}")
        state = query(f"""select settings_version || ' ' || (select count(*) from game.members m
          where m.lobby_id=l.id and ready_version is not null) from game.lobbies l where id='{lobby_id}';""")
        expect(state == "2 0", "Readiness survived a settings change")
    leader, lobby_id, _ = lobby()
    replies = race([lobby_id], *(command(leader, "manage_lobby_v1", action="replace_settings", lobbyId=lobby_id,
                                         settingsVersion=1, settings=SETTINGS) for _ in range(2)))
    expect(codes(replies) == ["OK", "STALE_VERSION"], f"Two settings changes gave {codes(replies)}")


def check_invites():
    leader, lobby_id, material = lobby()
    replies = race([lobby_id],
                   command(leader, "manage_lobby_v1", action="rotate_invite", lobbyId=lobby_id, settingsVersion=1, **invite()),
                   command(guest(), "join_lobby_v1", name="Late", inviteToken=material["inviteToken"]))
    expect(codes(replies) == ["OK", "INVITE_UNAVAILABLE"] and members(lobby_id) == 1, "Joined on a rotated invite")
    # Two members try to swap lobbies. Locks taken in one order cannot deadlock.
    first, second = lobby(), lobby()
    replies = race([first[1], second[1]],
                   command(first[0], "join_lobby_v1", name="Left", inviteToken=second[2]["inviteToken"]),
                   command(second[0], "join_lobby_v1", name="Right", inviteToken=first[2]["inviteToken"]))
    expect(codes(replies) == ["FORBIDDEN", "FORBIDDEN"], f"Swapping lobbies gave {codes(replies)}")


def request(path, key, body, token=None):
    headers = {"apikey": key, "Content-Type": "application/json", "Content-Profile": "api"}
    if token:
        headers["Authorization"] = "Bearer " + token
    req = urllib.request.Request(BASE + path, headers=headers, data=json.dumps(body).encode())
    try:
        with HTTP.open(req, timeout=10) as response:
            return response.status, json.load(response)
    except urllib.error.HTTPError as err:
        return err.code, json.load(err)


def check_rest():
    config = json.loads(subprocess.check_output([*CLI, "status", "-o", "json"], text=True, stderr=subprocess.DEVNULL))
    expect(config.get("API_URL") == BASE, "Run against the isolated local stack only")
    key = config.get("PUBLISHABLE_KEY") or config["ANON_KEY"]
    tokens = []
    for _ in range(2):
        status, data = request("/auth/v1/signup", key, {})
        expect(status == 200 and data["user"]["is_anonymous"], "Local anonymous signup failed")
        guests.append(uuid.UUID(data["user"]["id"]))
        tokens.append(data["access_token"])
    material = invite()
    create = {"input": {"requestId": str(uuid.uuid4()), "name": "Aster", "settings": SETTINGS, **material}}
    rpc = "/rest/v1/rpc/"
    status, error = request(rpc + "create_lobby_v1", key, create)
    expect(status == 401 and error["code"] == "42501", "A logged-out caller reached create_lobby_v1")
    status, created = request(rpc + "create_lobby_v1", key, create, tokens[0])
    expect(status == 200 and created["ok"], "Could not create over REST")
    lobby_id = created["snapshot"]["lobbyId"]
    outsider = {"input": {"requestId": str(uuid.uuid4()), "lobbyId": lobby_id, "settingsVersion": 1, "action": "cancel"}}
    status, reply = request(rpc + "manage_lobby_v1", key, outsider, tokens[1])
    expect(status == 200 and reply == {"ok": False, "code": "NOT_MEMBER"}, "An outsider managed the lobby")
    status, reply = request(rpc + "join_lobby_v1", key, {"input": {
        "requestId": str(uuid.uuid4()), "name": "Birch", "joinCode": material["joinCode"]}}, tokens[1])
    expect(status == 200 and reply["snapshot"]["lobbyId"] == lobby_id, "Could not join over REST")
    status, _ = request(rpc + "run_command", key, {"p_operation": "create_lobby_v1", "p_input": {}}, tokens[0])
    expect(status == 404, "A private function was exposed")


def main():
    # W06's functions may not be here yet. Install the suite's stand-ins for
    # the duration, and remove only those.
    missing = [f for f in W06 if query(f"select to_regprocedure('{f}') is null;") == "t"]
    block = re.search(r"do \$support\$.*?end \$support\$;", (HERE / "support.psql").read_text(encoding="utf-8"), re.S)
    try:
        query(block.group())
        for check in (check_last_seat, check_joins, check_settings, check_invites, check_rest):
            check()
            print("PASS:", check.__name__.removeprefix("check_").replace("_", " "))
        if missing:
            print("NOTE: stand-ins used for", ", ".join(f.split("(")[0] for f in missing))
    finally:
        if guests:
            ids = ",".join(f"'{actor}'" for actor in guests)
            query(f"""begin; delete from game.lobbies where id in (select lobby_id from game.members where guest_id in ({ids}));
              delete from auth.users where id in ({ids}) and is_anonymous; commit;""")
        if missing:
            query("drop function if exists " + ", ".join(reversed(missing)) + ";")


if __name__ == "__main__":
    main()
