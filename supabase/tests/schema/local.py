"""Opt-in W01 integration check. Run against the disposable local stack only.

Usage: python3 supabase/tests/schema/local.py [path/to/supabase]
No secrets or account identifiers are printed. No hosted URL is accepted.
"""
import json
import subprocess
import sys
import time
import tomllib
import urllib.error
import urllib.request
import uuid
from pathlib import Path

CLI = sys.argv[1] if len(sys.argv) > 1 else "supabase"
CONFIG = tomllib.loads((Path(__file__).resolve().parents[2] / "config.toml").read_text(encoding="utf-8"))
BASE = f"http://127.0.0.1:{CONFIG['api']['port']}"
DB = ["docker", "exec", "-i", f"supabase_db_{CONFIG['project_id']}",
      "psql", "-U", "postgres", "-d", "postgres", "-XqAt", "-v", "ON_ERROR_STOP=1"]
HTTP = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def query(sql):
    result = subprocess.run(DB, input=sql, text=True, capture_output=True, timeout=15)
    if result.returncode:
        raise RuntimeError("Local SQL probe failed. Verify a fresh W01 migration and local Docker.")
    return result.stdout.strip()


def expect(ok, label):
    if not ok:
        raise RuntimeError(label)


def request(path, key, token=None, schema=None):
    headers = {"apikey": key, "Content-Type": "application/json"}
    if token:
        headers["Authorization"] = "Bearer " + token
    if schema:
        headers["Accept-Profile"] = schema
    req = urllib.request.Request(BASE + path, headers=headers, data=None if token else b"{}")
    try:
        with HTTP.open(req, timeout=10) as response:
            return response.status, json.load(response)
    except urllib.error.HTTPError as err:
        return err.code, json.load(err)


def signup(key):
    status, data = request("/auth/v1/signup", key)
    expect(status == 200 and data["user"]["is_anonymous"], "Local anonymous signup failed")
    token = data["access_token"]
    actor = uuid.UUID(data["user"]["id"])
    status, identity = request("/auth/v1/user", key, token)
    expect(status == 200 and uuid.UUID(identity["id"]) == actor, "Guest session mismatch")
    status, error = request("/rest/v1/members", key, token, "game")
    expect(status == 406 and error["code"] == "PGRST106", "Private schema was exposed")
    status, _ = request("/rest/v1/assignments", key, token, "api")
    expect(status == 404, "Assignments exposed through api")
    return actor


def claims(actor):
    return f"""set local role homierun_engine;
      set local request.jwt.claims = '{{"sub":"{actor}","is_anonymous":true}}';"""


def check_lock(lobby, actor):
    # Control two connections explicitly. Release only after observing the wait.
    holder = subprocess.Popen(DB, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
    waiter = subprocess.Popen(DB, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
    try:
        holder.stdin.write(f"begin; select 1 from game.lobbies where id='{lobby}' for update;\n")
        holder.stdin.flush()
        expect(holder.stdout.readline().strip() == "1", "Lobby row missing")
        waiter.stdin.write(f"""begin;
          set local application_name = 'w01-{lobby}';
          set local statement_timeout = '10s';
          {claims(actor)}
          select extract(epoch from locked_at) from game.lock_member('{lobby}');
          commit;
        """)
        waiter.stdin.close()
        for _ in range(20):
            blocked = query(f"""select count(*) from pg_stat_activity
              where application_name='w01-{lobby}' and wait_event_type='Lock';""")
            if blocked == "1":
                break
            time.sleep(0.1)
        else:
            raise RuntimeError("Second connection did not block on the lobby")
        holder.stdin.write("select extract(epoch from clock_timestamp()); commit;\n")
        holder.stdin.close()
        release = float(holder.stdout.readline())
        expect(waiter.wait(timeout=12) == 0, "Second connection failed")
        observed = float(waiter.stdout.readline())
        expect(observed >= release, "Sampled time before acquiring lobby lock")
    finally:
        for session in (holder, waiter):
            if session.poll() is None:
                session.terminate()
            session.wait(timeout=5)


def main():
    config = json.loads(subprocess.check_output([CLI, "status", "-o", "json"], text=True))
    expect(config.get("API_URL") == BASE, "Run against this checkout's local stack only")
    key = config.get("PUBLISHABLE_KEY") or config["ANON_KEY"]
    lobby, seat = uuid.uuid4(), uuid.uuid4()
    guests = []
    try:
        for _ in range(2):
            guests.append(signup(key))
        first, second = guests
        expect(first != second, "Independent sessions required")
        query(f"""begin;
          {claims(first)}
          select game.lock_guest();
          insert into game.lobbies(id,leader_seat_id,settings) values ('{lobby}','{seat}','{{}}');
          insert into game.members(lobby_id,seat_id,guest_id,nickname)
            values ('{lobby}','{seat}',game.actor(),'Local Guest');
          commit;""")
        count = query(f"begin; {claims(second)} select count(*) from game.lock_member('{lobby}'); rollback;")
        expect(count == "0", "Nonmember received access")
        check_lock(lobby, first)
        print("PASS: anonymous sessions, REST denial, nonmember denial, post-lock timestamp")
    finally:
        query(f"delete from game.lobbies where id='{lobby}';")
        for guest in guests:
            query(f"delete from auth.users where id='{guest}' and is_anonymous;")


if __name__ == "__main__":
    main()
