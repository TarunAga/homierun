"""Opt-in W06 integration check. Run against the disposable local stack only.

Usage, from the project root: python supabase/tests/clock/local.py [path/to/supabase]
Reads the project and ports from supabase/config.toml, so it can only reach a
local stack. Where W05's functions are absent it installs the test stand-ins
from fixtures.psql and drops them again. Prints no secrets or identifiers.
"""
import json
import shutil
import subprocess
import sys
import threading
import time
import tomllib
import urllib.error
import urllib.request
import uuid
from datetime import datetime
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
CONFIG = tomllib.loads((ROOT / "supabase/config.toml").read_text(encoding="utf-8"))
BASE = f"http://127.0.0.1:{CONFIG['api']['port']}"
DB = ["docker", "exec", "-i", f"supabase_db_{CONFIG['project_id']}",
      "psql", "-U", "postgres", "-d", "postgres", "-XqAt", "-v", "ON_ERROR_STOP=1"]
HTTP = urllib.request.build_opener(urllib.request.ProxyHandler({}))
FIXTURES = (HERE / "fixtures.psql").read_text(encoding="utf-8")
STUBS = FIXTURES[FIXTURES.index("do $stubs$"):FIXTURES.index("end $stubs$;") + len("end $stubs$;")]
HELPERS = ["game.failure(text,integer)", "game.zone_schedule(jsonb)", "game.ready_to_start(uuid,timestamptz)"]

# Every phase and result, from every seat. The transaction is rolled back.
SNAPSHOTS = """begin;
""" + FIXTURES + r"""
select clock_test.make_lobby(1, 3);
select clock_test.make_match(k, 4) from generate_series(2, 5) k;
select clock_test.make_match(6, 3, '{"parkOutline":{"type":"Polygon",
  "coordinates":[[[-0.001,-0.01],[0.01,-0.01],[0.01,0.01],[-0.001,0.01],[-0.001,-0.01]]]}}');
select clock_test.make_match(7, 3, '{"roundSeconds":[60]}');
create function pg_temp.line(label text, phase text, reply jsonb) returns text language sql
  return concat_ws(E'\t', label, phase, reply);
create function pg_temp.lines(label text, phase text, k integer, tracking text default 'good') returns setof text
language sql as $$
  select pg_temp.line(label || ' seat ' || row_number() over (order by m.seat_id), phase,
    game.reply(m.lobby_id, m.seat_id, clock_timestamp(), tracking))
  from game.members m where m.lobby_id = clock_test.lobby(k) $$;
create function pg_temp.go(k integer, s numeric) returns void language sql as $$
  select game.advance(clock_test.lobby(k), clock_test.at(k, s)) $$;
set local role homierun_engine;
\o /dev/null
select set_config('client_min_messages', 'error', true);
\o
select pg_temp.lines('waiting', 'waiting', 1, null);
select pg_temp.line('refused', 'STALE_VERSION', clock_test.start(clock_test.guest(1, 1), clock_test.command(1, 1, '{"settingsVersion":5}')));
select pg_temp.line('started', 'dispersal', clock_test.start(clock_test.guest(1, 1), clock_test.command(1, 1)));
select pg_temp.line('conflict', 'REQUEST_CONFLICT', clock_test.start(clock_test.guest(1, 1), clock_test.command(1, 1, '{"settingsVersion":5}')));
select pg_temp.lines('dispersal', 'dispersal', k) from generate_series(1, 7) k;
\o /dev/null
select pg_temp.go(k, 30) from generate_series(2, 7) k;
select clock_test.eliminate(2, 1, 1), clock_test.eliminate(3, 1, 1), clock_test.eliminate(3, 3, 1), clock_test.eliminate(3, 4, 1, 'disqualified');
select clock_test.cover_all(k, 1) from generate_series(2, 7) k;
\o
select pg_temp.lines('round one', 'active', k) from generate_series(2, 7) k;
select pg_temp.line('unchanged', 'unchanged', game.reply(clock_test.lobby(2), clock_test.seat(2, 1), now(), 'weak', 12));
\o /dev/null
select pg_temp.go(k, 330) from generate_series(2, 7) k;
\o
select pg_temp.lines('reveal', 'intermission', k) from unnest(array[2, 4, 5, 6]) k;
select pg_temp.lines('all out early', 'finished', 3);
select pg_temp.lines('single round', 'finished', 7);
\o /dev/null
select pg_temp.go(k, 360) from unnest(array[2, 4, 5, 6]) k;
\o
select pg_temp.lines('round two', 'active', k) from unnest(array[2, 4, 5, 6]) k;
\o /dev/null
select game.cancel(clock_test.lobby(5), now(), 'SAFETY');
select clock_test.cover_all(k, 2) from unnest(array[2, 4]) k;
select pg_temp.go(k, 626), clock_test.cover_all(k, 3) from unnest(array[2, 4]) k;
select pg_temp.go(k, 828), clock_test.cover_all(k, 4) from unnest(array[2, 4]) k;
select pg_temp.go(k, 967), clock_test.cover_all(k, 5) from unnest(array[2, 4]) k;
select clock_test.cover(4, 5, null, 31);
\o
select pg_temp.lines('cancelled', 'cancelled', 5);
select pg_temp.lines('final round', 'active', k) from unnest(array[2, 4]) k;
\o /dev/null
select pg_temp.go(k, 1027) from unnest(array[2, 4, 6]) k;
\o
select pg_temp.lines('hiders win', 'finished', 2);
select pg_temp.lines('tagger outage', 'finished', 4);
select pg_temp.lines('hider gaps', 'finished', 6);
rollback;
"""


def run(command, sql):
    result = subprocess.run(command, input=sql, text=True, encoding="utf-8", capture_output=True,
                            timeout=60, cwd=ROOT)
    if result.returncode:
        raise RuntimeError("Local probe failed: " + result.stderr.strip()[-600:])
    return result.stdout.strip()


def query(sql):
    return run(DB, sql)


def expect(ok, label):
    if not ok:
        raise RuntimeError(label)


def request(path, key, token=None, body=None):
    headers = {"apikey": key, "Content-Type": "application/json", "Content-Profile": "api"}
    if token:
        headers["Authorization"] = "Bearer " + token
    req = urllib.request.Request(BASE + path, headers=headers, data=json.dumps(body or {}).encode())
    try:
        with HTTP.open(req, timeout=15) as response:
            return response.status, json.load(response)
    except urllib.error.HTTPError as err:
        return err.code, json.load(err)


def start(key, token, command):
    return request("/rest/v1/rpc/start_match_v1", key, token, {"input": command})


class Held:
    """Hold a lobby row in one connection while real requests queue behind it."""

    def __init__(self, lobby):
        self.lobby = lobby

    def __enter__(self):
        self.session = subprocess.Popen(DB, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
        self.session.stdin.write(f"begin; select 1 from game.lobbies where id='{self.lobby}' for update;\n")
        self.session.stdin.flush()
        expect(self.session.stdout.readline().strip() == "1", "Lobby row missing")
        return self

    def wait_for(self, waiters, who="usename = 'authenticator' and query like '%start_match_v1%'"):
        for _ in range(50):
            blocked = query(f"select count(*) from pg_stat_activity where wait_event_type = 'Lock' and {who};")
            if blocked == str(waiters):
                return
            time.sleep(0.1)
        raise RuntimeError("Sessions did not queue on the lobby")

    def __exit__(self, *_):
        if self.session.poll() is None:
            self.session.stdin.write("commit;\n")
            self.session.stdin.close()
            self.session.wait(timeout=10)


def together(lobby, calls, before_release=lambda: None):
    replies = [None] * len(calls)

    def call(index):
        replies[index] = start(*calls[index])

    threads = [threading.Thread(target=call, args=(i,)) for i in range(len(calls))]
    with Held(lobby) as held:
        for thread in threads:
            thread.start()
        held.wait_for(len(calls))
        before_release()
    for thread in threads:
        thread.join(timeout=20)
    expect(all(r and r[0] == 200 for r in replies), "A queued start failed")
    return [r[1] for r in replies]


def make_lobby(guests):
    lobby = uuid.uuid4()
    seats = [uuid.uuid4() for _ in guests]
    rows = ",".join(f"('{lobby}','{seat}','{guest}','Local {i}',1,clock_timestamp())"
                    for i, (seat, (guest, _)) in enumerate(zip(seats, guests)))
    query(f"""begin;
      insert into game.guest_activity(guest_id) values {",".join(f"('{g}')" for g, _ in guests)}
        on conflict do nothing;
      insert into game.lobbies(id,leader_seat_id,settings,revision,invite_digest,code_digest) values
        ('{lobby}','{seats[0]}','{{"center":{{"lat":0,"lng":0}},"startRadiusM":200,"parkOutline":null,
          "shrinkPct":15,"catchM":25,"taggerCount":1,"roundSeconds":[30,45],"dispersalSeconds":30,
          "breakSeconds":[null]}}',10,'\\x01','\\x02');
      insert into game.members(lobby_id,seat_id,guest_id,nickname,ready_version,ready_fix_at) values {rows};
      commit;""")
    return lobby


def command(lobby):
    return {"requestId": str(uuid.uuid4()), "lobbyId": str(lobby), "settingsVersion": 1, "expectedRevision": 10}


def totals(lobby):
    return query(f"""select format('%s %s %s %s', count(distinct m.id), (select count(*) from game.rounds r where r.match_id = any(array_agg(m.id))),
        count(*) filter (where a.role = 'tagger'), count(*))
      from game.matches m join game.assignments a on a.match_id = m.id where m.lobby_id = '{lobby}';""")


def reschedule(lobby, seconds):
    """Move the whole persisted schedule so the next deadline is this far away."""
    return query(f"""begin;
      create temp table shift on commit drop as
        select id, date_trunc('milliseconds', clock_timestamp()) + interval '{seconds} seconds' - deadline as by
          from game.matches where lobby_id='{lobby}';
      update game.matches m set anchor_at = anchor_at + by, deadline = deadline + by from shift where shift.id = m.id;
      update game.rounds r set starts_at = starts_at + by, ends_at = ends_at + by from shift where shift.id = r.match_id;
      select game.wire_time(deadline) from game.matches where lobby_id='{lobby}';
      commit;""")


def outlast(deadline):
    """Require that everyone queued before the deadline, then wait until it is past."""
    expect(query(f"select clock_timestamp() < '{deadline}';") == "t", "Sessions queued too late to be useful")
    while query(f"select clock_timestamp() > '{deadline}'::timestamptz + interval '300 ms';") != "t":
        time.sleep(0.1)


# How each internal caller uses the clock: lock, sample the time, advance, act.
JOBS = {
    "sweep": "",
    "settle": "select game.settle('{lobby}', :'now');",
    "cancel": "select 'cancelled' from game.cancel('{lobby}', :'now', 'PROBE');",
}


def reduce_together(lobby, order, before_release=lambda: None):
    """Queue private callers in a known order on separate connections."""
    tag, sessions, answers = "w06-" + uuid.uuid4().hex[:8], [], {}
    try:
        with Held(lobby) as held:
            for count, job in enumerate(order, 1):
                session = subprocess.Popen(DB, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
                sessions.append(session)
                session.stdin.write(f"""set application_name = '{tag}'; set statement_timeout = '15s';
                  begin; set local role homierun_engine;
                  select 1 as locked from game.lobbies where id = '{lobby}' for update \\gset
                  select clock_timestamp() as now \\gset
                  select game.advance('{lobby}', :'now');
                  {JOBS[job].format(lobby=lobby)}
                  commit;\n""")
                session.stdin.close()
                held.wait_for(count, f"application_name = '{tag}'")
            before_release()
        for job, session in zip(order, sessions):
            answers[job] = session.stdout.read().split()
            expect(session.wait(timeout=20) == 0, f"The {job} session failed")
        return answers
    finally:
        for session in sessions:
            if session.poll() is None:
                session.terminate()
            session.wait(timeout=5)


def check_reducers(key, guests):
    """Settle and cancel against a sweep, in both orders, before and across deadlines."""
    def play(target, everyone_out):
        # Reach round one or the final round two.
        lobby = make_lobby(guests[:3])
        expect(start(key, guests[0][1], command(lobby))[1]["ok"], "Could not start a match")
        query(f"""begin; set local role homierun_engine;
          select game.advance('{lobby}', anchor_at + interval '{30 if target == 1 else 90} seconds')
            from game.matches where lobby_id = '{lobby}';
          insert into game.outcomes(match_id, seat_id, round_index, reason, decided_at)
            select match_id, seat_id, 1, 'disqualified', now() from game.assignments
            where lobby_id = '{lobby}' and role = 'hider' and {everyone_out}; commit;""")
        return lobby

    def state(lobby):
        return query(f"""select format('%s %s %s %s %s', m.phase, m.winner, l.revision,
            (select count(*) from game.outcomes o where o.match_id = m.id),
            l.settings is null and m.center is null and not exists (
              select from game.members where lobby_id = l.id and participating))
          from game.lobbies l join game.matches m on m.lobby_id = l.id where l.id = '{lobby}';""")

    def scenario(target, order, crosses, answers, final, retained=None, everyone_out=True):
        lobby = play(target, everyone_out)
        label = " then ".join(order) + (" across a deadline" if crosses else "")
        try:
            deadline = reschedule(lobby, 3 if crosses else 30)
            seen = reduce_together(lobby, order, (lambda: outlast(deadline)) if crosses else (lambda: None))
            expect(seen == answers, f"{label}: callers saw {seen}")
            expect(state(lobby) == final, f"{label}: ended as {state(lobby)}")
            if retained:
                expect(query(f"""select expires_at = '{deadline}'::timestamptz + interval '24 hours'
                  from game.lobbies where id='{lobby}';""") == retained, f"{label}: retention moved")
        finally:
            query(f"delete from game.lobbies where id='{lobby}';")

    # Revision 13 is one transition after round one opened. An early finish or a
    # finish at the deadline adds one more. Whoever comes second adds nothing.
    for order in (("sweep", "settle"), ("settle", "sweep")):
        scenario(2, order, False, {"sweep": ["f"], "settle": ["f", "t"]}, "finished taggers 13 2 t", "f")
        first = order[0]
        scenario(2, order, True, {"sweep": ["t" if first == "sweep" else "f"],
                                  "settle": ["t" if first == "settle" else "f", "f"]}, "finished taggers 13 2 t", "t")
    for order in (("sweep", "cancel"), ("cancel", "sweep")):
        first = order[0]
        moved = {"sweep": ["t" if first == "sweep" else "f"], "cancel": ["t" if first == "cancel" else "f", "cancelled"]}
        scenario(1, order, False, {"sweep": ["f"], "cancel": ["f", "cancelled"]}, "cancelled  13 2 t")
        # The reveal happens first and is then cancelled, one revision each.
        scenario(1, order, True, moved, "cancelled  14 0 t", everyone_out=False)
        # The final deadline passed first, so the result stands.
        scenario(2, order, True, moved, "finished taggers 13 2 t", "t")


def check_requests(key, guests):
    leader, second = guests[0][1], guests[1][1]
    lobby = make_lobby(guests[:3])
    try:
        status, _ = start(key, None, command(lobby))
        expect(status in (401, 403), "Signed-out start was not refused")
        expect(start(key, second, command(lobby))[1] == {"ok": False, "code": "FORBIDDEN"}, "Non-leader could start")
        expect(start(key, guests[3][1], command(lobby))[1] == {"ok": False, "code": "NOT_MEMBER"}, "Outsider could start")

        replies = together(lobby, [(key, leader, command(lobby)), (key, leader, command(lobby))])
        won = [r for r in replies if r["ok"]]
        lost = [r for r in replies if not r["ok"]]
        expect(len(won) == 1 and lost == [{"ok": False, "code": "PHASE_CHANGED"}], "Two starts did not yield one winner")
        expect(totals(lobby) == "1 2 1 3", "Expected one match, one schedule and one tagger")
    finally:
        query(f"delete from game.lobbies where id='{lobby}';")

    lobby = make_lobby(guests[:3])
    try:
        same = command(lobby)
        first, retry = together(lobby, [(key, leader, same), (key, leader, same)])
        expect(first["ok"] and first["snapshot"] == retry["snapshot"], "A simultaneous retry saw another match")
        expect(totals(lobby) == "1 2 1 3", "The retry duplicated a match")

        opens = reschedule(lobby, 3)
        closes = query(f"""select game.wire_time(ends_at) from game.rounds r join game.matches m on m.id = match_id
          where lobby_id = '{lobby}' and r.round_index = 1;""")

        def past_deadline():
            outlast(opens)

        current, stale = together(lobby, [(key, leader, same), (key, leader, command(lobby))], past_deadline)
        snapshot = current["snapshot"]
        expect(snapshot["phase"] == "active" and snapshot["roundIndex"] == 1, "Did not advance after the lock wait")
        expect(snapshot["deadline"] == closes, "Waiting on the lock added time")
        expect(datetime.fromisoformat(current["serverNow"]) > datetime.fromisoformat(opens), "Sampled time before the lock")
        expect(stale == {"ok": False, "code": "PHASE_CHANGED"}, "Stale command was accepted")
        expect(snapshot["revision"] == 12 and query(
            f"select format('%s %s', phase, revision) from game.matches join game.lobbies l on l.id = lobby_id where l.id='{lobby}';"
        ) == "active 12", "The transition was not committed exactly once")
    finally:
        query(f"delete from game.lobbies where id='{lobby}';")


def main():
    cli = sys.argv[1] if len(sys.argv) > 1 else "supabase"
    found = shutil.which(cli)
    expect(found, "Pass the path to the pinned Supabase CLI")
    # Resolve fully. Windows cannot run a batch shim through forward slashes.
    status = json.loads(subprocess.check_output([str(Path(found).resolve()), "status", "-o", "json"],
                                                text=True, stderr=subprocess.DEVNULL, cwd=ROOT))
    expect(status.get("API_URL") == BASE, "Run against this checkout's local stack only")
    key = status.get("PUBLISHABLE_KEY") or status["ANON_KEY"]

    replies = "\n".join(line for line in query(SNAPSHOTS).splitlines() if line.count("\t") == 2)
    print("PASS:", run(["node", str(HERE / "validate.mjs")], replies))

    missing = [h for h in HELPERS if query(f"select to_regprocedure('{h}') is null;") == "t"]
    guests = []
    try:
        if missing:
            query(STUBS + "\nnotify pgrst, 'reload schema';")
        for _ in range(4):
            code, data = request("/auth/v1/signup", key)
            expect(code == 200 and data["user"]["is_anonymous"], "Local anonymous signup failed")
            guests.append((uuid.UUID(data["user"]["id"]), data["access_token"]))
        check_requests(key, guests)
        print("PASS: authenticated REST start, access denial, raced starts, raced retry, lock held across a deadline")
        check_reducers(key, guests)
        print("PASS: settle and cancel raced a sweep in both orders, before and across deadlines")
    finally:
        for guest, _ in guests:
            query(f"delete from auth.users where id='{guest}' and is_anonymous;")
        for helper in missing:
            query(f"drop function if exists {helper};")


if __name__ == "__main__":
    main()
