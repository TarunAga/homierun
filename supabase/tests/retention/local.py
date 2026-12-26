"""Opt-in W10 integration check. Run against the disposable local stack only.

Usage, from the project root: python supabase/tests/retention/local.py [path/to/supabase]
Waits for pg_cron to run every job, then removes the schedule while it races
the same jobs against real guest requests on separate connections. Restores the
schedule and the admission limit at the end. Takes about three minutes and prints
no secrets or identifiers.
"""
import importlib.util
import json
import shutil
import subprocess
import sys
import threading
import time
import uuid
from pathlib import Path

CLOCK = Path(__file__).resolve().parents[1] / "clock"
spec = importlib.util.spec_from_file_location("clock_local", CLOCK / "local.py")
base = importlib.util.module_from_spec(spec)
sys.dont_write_bytecode = True
spec.loader.exec_module(base)
query, expect, Held = base.query, base.expect, base.Held

# Signs in as the job role over the same local address pg_cron uses.
JOBS = base.DB[:base.DB.index("psql")] + ["psql", "-h", "127.0.0.1", "-U", "homierun_jobs", "-d", "postgres",
                                          "-XqAt", "-v", "ON_ERROR_STOP=1"]
FULL = {"ok": False, "code": "CAPACITY_REACHED", "retryAfterMs": 10000}
DENIED = {"ok": False, "code": "FORBIDDEN"}
accounts = []


def job(name):
    base.run(JOBS, f"call game.run_{name}();")


def one(sql):
    return query("select " + sql + ";")


def signup(key):
    code, data = base.request("/auth/v1/signup", key)
    expect(code == 200 and data["user"]["is_anonymous"], "Local anonymous signup failed")
    accounts.append(data["user"]["id"])
    return uuid.UUID(data["user"]["id"]), data["access_token"], data["refresh_token"]


def synthetic(count):
    """Guests that never sign in, for lobbies nobody plays through REST."""
    made = [(uuid.uuid4(), None) for _ in range(count)]
    accounts.extend(str(g) for g, _ in made)
    query("insert into auth.users(id, is_anonymous, created_at) values "
          + ",".join(f"('{g}', true, now())" for g, _ in made) + ";")
    return made


def waiting(guests):
    lobby = base.make_lobby([g[:2] for g in guests])
    query(f"""update game.lobbies set invite_digest = decode(md5('{lobby}'), 'hex'),
      code_digest = decode(md5('code{lobby}'), 'hex') where id = '{lobby}';""")
    return lobby


def playing(guests, seconds):
    """A started match whose next deadline is this many seconds away."""
    lobby = waiting(guests)
    query(f"""begin; set local role homierun_engine; select game.clock_start('{lobby}', clock_timestamp()); commit;""")
    base.reschedule(lobby, seconds)
    return lobby


def state(lobby):
    return one(f"""concat_ws(' ', l.status, l.revision, m.phase) from game.lobbies l
      left join game.matches m on m.lobby_id = l.id where l.id = '{lobby}'""")


def drop(*lobbies):
    query(f"delete from game.lobbies where id in ({','.join(repr(str(l)) for l in lobbies)});")


def rpc(key, guest, name, /, **body):
    status, reply = base.request(f"/rest/v1/rpc/{name}", key, guest[1], {"input": {"requestId": str(uuid.uuid4()), **body}})
    expect(status == 200, f"{name} returned HTTP {status}")
    return reply


def sync(key, guest, lobby):
    return rpc(key, guest, "sync_v1", lobbyId=str(lobby), knownRevision=None, roundIndex=None)


class Background:
    """Run calls on threads and collect their answers in order."""

    def __init__(self):
        self.threads, self.answers = [], {}

    def start(self, call):
        index = len(self.threads)
        thread = threading.Thread(target=lambda: self.answers.__setitem__(index, call()))
        self.threads.append(thread)
        thread.start()

    def finish(self):
        for thread in self.threads:
            thread.join(timeout=30)
        expect(len(self.answers) == len(self.threads), "A background request failed")
        return [self.answers[i] for i in range(len(self.threads))]


class Open:
    """Keep one uncommitted statement open on its own connection."""

    def __init__(self, connection, sql):
        self.session = subprocess.Popen(connection, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
        self.session.stdin.write(f"begin;\n{sql}\n")
        self.session.stdin.flush()

    def __enter__(self):
        self.first = self.session.stdout.readline().strip()
        return self

    def __exit__(self, *_):
        self.session.stdin.write("commit;\n")
        self.session.stdin.close()
        expect(self.session.wait(timeout=15) == 0, "The open session failed")


def queued(pattern, count=1):
    """Wait until this many requests are blocked by a lock."""
    for _ in range(80):
        if one(f"""count(*) from pg_stat_activity where wait_event_type = 'Lock' and usename in ('authenticator', 'postgres')
            and query like '%{pattern}%' and pid <> pg_backend_pid()""") == str(count):
            return
        time.sleep(0.1)
    raise RuntimeError(f"Expected {count} blocked by a lock: {pattern}")


def age(guest, activity="26 hours"):
    """Make an account look unused since yesterday."""
    old = "clock_timestamp() - interval '26 hours'"
    query(f"""update auth.users set created_at = {old}, last_sign_in_at = {old} where id = '{guest[0]}';
      update auth.sessions set created_at = {old}, updated_at = {old} where user_id = '{guest[0]}';
      update game.guest_activity set last_seen_at = clock_timestamp() - interval '{activity}' where guest_id = '{guest[0]}';""")


def exists(guest):
    return one(f"count(*) from auth.users where id = '{guest[0]}'") == "1"


def check_cron(key):
    """Leave due work of every kind alone until pg_cron has done it."""
    abandoned, idle = playing(synthetic(3), -5000), waiting(synthetic(3))
    ended, live = waiting(synthetic(3)), playing(synthetic(3), -20)
    query(f"update game.lobbies set expires_at = now() - interval '1 second' where id = '{idle}';")
    query(f"""begin; set local role homierun_engine; select game.cancel('{ended}', now(), 'PROBE'); commit;
      update game.lobbies set expires_at = now() - interval '1 second' where id = '{ended}';
      begin; set local role homierun_engine; select game.advance('{live}', clock_timestamp());
      insert into game.latest_fixes select m.id, 1, a.seat_id, gen_random_uuid(), gis.st_point(0, 0, 4326)::gis.geography, 5,
        clock_timestamp() - interval '11 seconds', clock_timestamp() from game.matches m join game.assignments a on a.match_id = m.id
        where m.lobby_id = '{live}'; commit;""")
    base.reschedule(live, 600)
    unused, fresh = signup(key), signup(key)
    age(unused)
    # The guest job is hourly. Give it an extra schedule for this check.
    base.run(JOBS, "select cron.schedule('homierun-guests-probe', '* * * * *', 'call game.run_guests()');")
    since = one("clock_timestamp()")
    try:
        for _ in range(100):
            done = one(f"""count(distinct command) from cron.job_run_details where start_time > '{since}'
              and username = 'homierun_jobs' and status = 'succeeded'""")
            if done == "3":
                break
            time.sleep(1)
        else:
            raise RuntimeError("pg_cron did not run every job")
    finally:
        base.run(JOBS, "select cron.unschedule('homierun-guests-probe');")
    try:
        expect(one(f"count(*) from cron.job_run_details where start_time > '{since}' and status = 'failed'") == "0", "A job failed")
        expect(state(abandoned) == "finished 12 finished", f"The abandoned match is {state(abandoned)}")
        expect(state(idle) == "cancelled 11", "The idle lobby stayed open")
        expect(state(ended) == "", "Expired results stayed")
        expect(state(live) == "playing 12 active" and one(f"""count(*) from game.latest_fixes f join game.matches m on m.id = f.match_id
          where lobby_id = '{live}'""") == "0", "Stale positions stayed in the running match")
        expect(not exists(unused) and exists(fresh), "Guest cleanup removed the wrong account")
        health = json.loads(one("game.health()"))
        expect(health["alerts"] == [] and all(run["ageSeconds"] < 120 for run in health["jobs"].values()),
               f"Unhealthy after a normal minute: {health['alerts']}")
    finally:
        drop(abandoned, idle, live)


def check_alert():
    warning = subprocess.run(base.DB, input="""begin; update game.job_runs set failed = 1 where job = 'guests';
      set local role homierun_jobs; select game.report_health(); rollback;""", text=True, capture_output=True, timeout=30)
    expect(warning.returncode == 0 and 'WARNING:  HomieRun health alerts: ["GUESTS_FAILURES"]' in warning.stderr, "No alert reached the log")
    refused = subprocess.run(JOBS, input="select count(*) from game.lobbies;", text=True, capture_output=True, timeout=30)
    expect(refused.returncode and "permission denied" in refused.stderr, "The job role can read a table")


# The operator's fallback in handoffs/W10.md, for a host that cannot run jobs as homierun_jobs.
# A job's own settings end with its role, so each command sets its limits. They apply to every commit.
FALLBACK = """
set role homierun_jobs;
select cron.unschedule(jobname) from cron.job where jobname like 'homierun-%';
reset role;
select cron.schedule(name, times, format($job$do $do$ begin
  perform set_config('lock_timeout', '2s', false), set_config('transaction_timeout', '30s', false);
  %s;
end $do$$job$, work)) from (values
  ('homierun-minute', '* * * * *', 'call game.run_minute()'),
  ('homierun-guests', '17 * * * *', 'call game.run_guests()'),
  ('homierun-health', '* * * * *', 'perform game.report_health()')) as jobs(name, times, work);
"""


def check_fallback():
    lobby = playing(synthetic(3), 600)
    query(FALLBACK)
    try:
        expect(one("string_agg(distinct username, ',') || count(*) from cron.job where jobname like 'homierun-%'") == "postgres3",
               "The fallback left two copies")
        query("""insert into cron.job_run_details(jobid, runid, username, command, status, start_time)
          select 0, -i, who, command, 'succeeded', now() - age from (values
            (1, 'homierun_jobs', 'call game.run_minute()', interval '4 days'), (2, 'postgres', 'do $$ begin call game.run_guests(); end $$', '4 days'),
            (3, 'postgres', 'select other_job()', '4 days'), (4, 'postgres', 'call game.run_minute()', '2 days')) as v(i, who, command, age);""")
        base.reschedule(lobby, -5)
        since = one("clock_timestamp()")
        for _ in range(80):
            if one(f"count(distinct command) from cron.job_run_details where start_time > '{since}' and username = 'postgres' and status = 'succeeded'") == "2":
                break
            time.sleep(1)
        else:
            raise RuntimeError("The fallback jobs did not run")
        expect(state(lobby).startswith("playing 12 "), f"The fallback left {state(lobby)}")
        expect(one("string_agg((-runid)::text, ',' order by runid desc) from cron.job_run_details where runid < 0") == "3,4",
               "The purge removed another job's history or kept too much of its own")
        expect(one(f"count(*) from cron.job_run_details where start_time > '{since}' and status = 'failed'") == "0", "A fallback job failed")
    finally:
        query("select cron.unschedule(jobname) from cron.job where jobname like 'homierun-%' and username = 'postgres'; delete from cron.job_run_details where runid < 0;")
        drop(lobby)


def check_sweeps(key, guests):
    group = [playing(synthetic(3), -5) for _ in range(8)]
    # Two whole sweeps on top of each other.
    both = Background()
    for _ in range(2):
        both.start(lambda: job("sweep") or True)
    both.finish()
    expect({state(l) for l in group} == {"playing 12 active"}, "Overlapping sweeps repeated or missed a transition")
    # One sweep stops half way through a lobby while another does the rest.
    for lobby in group:
        base.reschedule(lobby, -5)
    with Open(JOBS, "select lobby_id from game.job_step('advance', '{}');") as half:
        job("sweep")
        expect(state(half.first) == "playing 12 active", "Another sweep touched a lobby in progress")
        expect(sum(state(l) == "playing 13 intermission" for l in group) == 7, "One busy lobby held up the others")
    expect({state(l) for l in group} == {"playing 13 intermission"}, "A lobby advanced twice or not at all")
    drop(*group)

    # A player's heartbeat waits for the sweep, then sees its result.
    lobby = playing(guests[:3], -5)
    with Open(JOBS, "select lobby_id from game.job_step('advance', '{}');") as half:
        expect(half.first == str(lobby), "The sweep missed the match")
        request = Background()
        request.start(lambda: sync(key, guests[1], lobby))
        queued("sync_v1")
    reply = request.finish()[0]
    expect(reply["ok"] and reply["revision"] == 12 and reply["snapshot"]["phase"] == "active", "The heartbeat after a sweep is wrong")
    # The heartbeat holds the lobby and the sweep passes it by.
    base.reschedule(lobby, -5)
    request = Background()
    with Held(lobby):
        request.start(lambda: sync(key, guests[1], lobby))
        queued("sync_v1")
        job("sweep")
        expect(state(lobby) == "playing 12 active", "The sweep did not skip a busy lobby")
    expect(request.finish()[0]["revision"] == 13, "The heartbeat did not advance the match")
    job("sweep")
    expect(state(lobby) == "playing 13 intermission", "The sweep repeated a transition")

    # Cancelling a match while a sweep is ending it keeps the result.
    base.reschedule(lobby, -500)
    with Open(JOBS, "select lobby_id from game.job_step('advance', '{}');"):
        cancel = Background()
        cancel.start(lambda: query(f"""begin; set local role homierun_engine;
          select 1 from game.lobbies where id = '{lobby}' for update; select clock_timestamp() as now \\gset
          select game.advance('{lobby}', :'now'); select game.cancel('{lobby}', :'now', 'PROBE'); commit;""") or True)
        queued("for update")
    cancel.finish()
    expect(state(lobby) == "finished 14 finished", f"A late cancel left {state(lobby)}")
    drop(lobby)

    # An operator cancels while a heartbeat holds the lobby, then plays on.
    lobby = playing(guests[:3], 60)
    request, operator = Background(), Background()
    with Held(lobby):
        request.start(lambda: sync(key, guests[1], lobby))
        queued("sync_v1")
        operator.start(lambda: one(f"changed || ' ' || status from game.cancel_match('{lobby}')"))
        queued("cancel_match")
    expect(request.finish()[0]["snapshot"]["phase"] == "dispersal" and operator.finish() == ["true cancelled"], "The operator could not cancel")
    seen = rpc(key, guests[1], "resume_v1", lobbyId=str(lobby))
    expect(seen["ok"] and seen["snapshot"]["phase"] == "cancelled" and state(lobby) == "cancelled 12 cancelled", "Players missed the cancellation")
    drop(lobby)

    # The leader closes a waiting lobby just as it expires, in both orders.
    for sweep_first in (True, False):
        lobby = waiting(guests[:3])
        query(f"update game.lobbies set expires_at = clock_timestamp() - interval '1 second' where id = '{lobby}';")
        request = Background()

        def cancel_lobby():
            request.start(lambda: rpc(key, guests[0], "manage_lobby_v1", lobbyId=str(lobby), settingsVersion=1, action="cancel"))
            queued("manage_lobby_v1")

        if sweep_first:
            with Open(JOBS, "select lobby_id from game.job_step('expire', '{}');"):
                cancel_lobby()
        else:
            with Held(lobby):
                cancel_lobby()
                job("sweep")
                expect(state(lobby) == "waiting 10", "The sweep did not skip the leader's request")
        reply = request.finish()[0]
        job("sweep")
        expect(state(lobby) == "cancelled 11", f"The lobby closed as {state(lobby)}")
        expect(reply["ok"] or reply["code"] in ("PHASE_CHANGED", "NOT_MEMBER"), "The leader got an unexpected answer")
        drop(lobby)


def check_minute():
    """Break each half of the minute job in turn. The other half still works."""
    guest = synthetic(1)[0][0]

    def due():
        lobbies = [waiting(synthetic(3)) for _ in range(2)] + [playing(synthetic(3), -5)]
        query(f"""begin; set local role homierun_engine; select game.cancel('{lobbies[1]}', now(), 'PROBE'); commit;
          update game.lobbies set expires_at = now() - interval '1 second' where id in ('{lobbies[0]}', '{lobbies[1]}');
          insert into game.guest_activity(guest_id) values ('{guest}') on conflict do nothing;
          insert into game.rate_buckets(guest_id, operation, hits, resets_at) values ('{guest}', 'sync_v1', 1, now() - interval '1 second');
          update game.job_runs set last_success_at = now() - interval '10 minutes', failed = 0 where job in ('sweep', 'purge');""")
        return lobbies

    def result():
        return [state(l) for l in lobbies] + [one(f"count(*) from game.rate_buckets where guest_id = '{guest}'"),
                                               one("string_agg(job || ' ' || failed, ', ' order by job) from game.job_runs where job <> 'guests'")]

    def alerts():
        return set(json.loads(one("game.health()"))["alerts"]) & {f"{j}_{a}" for j in ("SWEEP", "PURGE") for a in ("LATE", "FAILURES")}

    # Both parts of the sweep break. The purge still does all its work.
    lobbies = due()
    query("alter table game.matches rename column deadline to w10_probe;")
    try:
        job("minute")
    finally:
        query("alter table game.matches rename column w10_probe to deadline;")
    expect(result() == ["waiting 10", "", "playing 11 dispersal", "0", "purge 0, sweep 2"], f"A broken sweep left {result()}")
    expect(alerts() == {"SWEEP_FAILURES"}, "Health blamed the wrong half")
    drop(*lobbies)

    # Removing expired rows breaks. Everything else still happens.
    lobbies = due()
    query("revoke execute on function game.purge_rows(integer) from homierun_jobs;")
    try:
        job("minute")
    finally:
        query("grant execute on function game.purge_rows(integer) to homierun_jobs;")
    expect(result() == ["cancelled 11", "", "playing 12 active", "1", "purge 1, sweep 0"], f"A broken purge left {result()}")
    expect(alerts() == {"PURGE_FAILURES"}, "Health blamed the wrong half")
    drop(*lobbies)

    # The purge hangs until the job is stopped. The sweep's work and record stay.
    query(f"delete from game.rate_buckets where guest_id = '{guest}';")
    lobbies = due()
    query("""create function public.w10_probe() returns trigger language plpgsql as $$ begin perform pg_sleep(10); return old; end $$;
      create trigger w10_probe before delete on game.rate_buckets for each row execute function public.w10_probe();""")
    try:
        stopped = subprocess.run(JOBS, input="set statement_timeout = '3s'; call game.run_minute();", text=True,
                                 capture_output=True, timeout=30)
    finally:
        query("drop trigger w10_probe on game.rate_buckets; drop function public.w10_probe();")
    expect(stopped.returncode and "statement timeout" in stopped.stderr, "The purge did not hang")
    expect(state(lobbies[2]) == "playing 12 active" and alerts() == {"PURGE_LATE"}, "A stopped purge hid the sweep")
    job("minute")
    expect(result() == ["cancelled 11", "", "playing 12 active", "0", "purge 0, sweep 0"] and not alerts(), "The next run did not recover")
    drop(*lobbies)


def check_backlog():
    """One guest's worth of a long outage, cleared by a single run."""
    guest = synthetic(1)[0][0]
    lobby = waiting(synthetic(3))
    query(f"""insert into game.guest_activity(guest_id) values ('{guest}');
      insert into game.request_keys(guest_id, operation, request_id, command_digest, lobby_id, expires_at)
        select '{guest}', 'stop_tracking_v1', gen_random_uuid(), '\\x01', '{lobby}', now() - interval '3 minutes'
          + greatest(0, i - 200000) * interval '1 hour' from generate_series(1, 200003) i;""")
    report = json.loads(one("game.health()"))
    expect(report["purgeBacklog"] == 100000 and "PURGE_BACKLOG" in report["alerts"], "Health missed the backlog")
    job("purge")
    expect(one(f"count(*) from game.request_keys where guest_id = '{guest}'") == "3", "The backlog was not cleared exactly")
    expect(one("processed >= 200000 and failed = 0 and duration_ms < 15000 from game.job_runs where job = 'purge'") == "t",
           "The purge fell behind")
    expect("PURGE_BACKLOG" not in json.loads(one("game.health()"))["alerts"], "The alert did not clear")
    drop(lobby)


def check_admission(key, guests):
    query("select game.set_admission(true, 1);")
    lobbies = [waiting(guests[:3]), waiting(guests[3:6])]
    commands = [base.command(l) for l in lobbies]

    def start(index):
        return base.start(key, guests[index * 3][1], commands[index])[1]

    def ready():
        query("update game.members set ready_fix_at = clock_timestamp() where ready_version is not null;")

    # Both starts are past every other check when the lock lets go.
    race = Background()
    ready()
    with Open(base.DB, "select 'held' from pg_advisory_xact_lock(1730, 0);"):
        for index in (0, 1):
            race.start(lambda index=index: start(index))
        queued("start_match_v1", 2)
    replies = race.finish()
    won = [i for i in (0, 1) if replies[i]["ok"]]
    expect(len(won) == 1 and replies[1 - won[0]] == FULL, "Two starts shared the last slot")
    winner, loser = won[0], 1 - won[0]
    expect(state(lobbies[loser]) == "waiting 10", "The refused lobby changed")
    expect(start(winner)["snapshot"]["matchId"] == replies[winner]["snapshot"]["matchId"], "The winner's retry failed while full")

    # The switch gives up instead of waiting without end, and changes nothing.
    with Open(base.DB, "select 'held' from pg_advisory_xact_lock(1730, 0);"):
        began = time.monotonic()
        refused = subprocess.run(base.DB, input="select game.set_admission(false, 7);", text=True, capture_output=True, timeout=30)
        expect(refused.returncode and "lock timeout" in refused.stderr and 4 < time.monotonic() - began < 9, "The switch did not give up")
    expect(one("a from game.admission a") == "(t,t,1)", "A refused switch changed the limit")

    # A start already in the queue beats the switch. A later one does not.
    query("select game.set_admission(true, 2);")
    race = Background()
    ready()
    with Open(base.DB, "select 'held' from pg_advisory_xact_lock(1730, 0);"):
        race.start(lambda: start(loser))
        queued("start_match_v1")
        race.start(lambda: query("select game.set_admission(false);"))
        queued("set_admission")
    expect(race.finish()[0]["ok"], "The queued start failed")
    expect(start(loser)["ok"] and start(winner)["ok"], "A retry failed after closing")
    drop(lobbies[loser])
    lobbies[loser], race = waiting(guests[loser * 3:loser * 3 + 3]), Background()
    commands[loser] = base.command(lobbies[loser])
    query("select game.set_admission(true);")
    ready()
    with Open(base.DB, "select 'held' from pg_advisory_xact_lock(1730, 0);"):
        race.start(lambda: query("select game.set_admission(false);"))
        queued("set_admission")
        race.start(lambda: start(loser))
        queued("start_match_v1")
    expect(race.finish()[1] == FULL, "A start slipped past the closed switch")
    base.reschedule(lobbies[winner], -1)
    expect(sync(key, guests[winner * 3], lobbies[winner])["snapshot"]["phase"] == "active", "Closing stopped a running match")
    query("select game.set_admission(true);")
    ready()
    expect(start(loser)["ok"], "The same request did not work after reopening")
    drop(*lobbies)


def check_guests(key, guests):
    target = waiting(guests[:3])
    token = "ab" * 16
    query(f"""begin; select set_config('request.jwt.claims', '{{"sub":"{guests[0][0]}"}}', true);
      update game.lobbies set invite_digest = game.invite_digest('inviteToken', '{token}') where id = '{target}'; commit;""")

    def join(guest, name):
        return rpc(key, guest, "join_lobby_v1", name=name, inviteToken=token)

    for seen in (True, False):
        # The join has started, so cleanup leaves the guest alone.
        guest = signup(key)
        if seen:
            expect(rpc(key, guest, "resume_v1")["code"] == "NOT_MEMBER", "A new guest has a lobby")
        age(guest)
        request = Background()
        with Held(target):
            request.start(lambda: join(guest, f"Early {seen}"))
            queued("join_lobby_v1")
            job("guests")
            expect(exists(guest), "Cleanup deleted a guest who was joining")
            expect(one("processed + failed from game.job_runs where job = 'guests'") == "0", "Cleanup did not skip a busy guest")
        expect(request.finish()[0]["ok"], "The join failed")
        age(guest)
        job("guests")
        expect(exists(guest), "Cleanup deleted a guest with a seat")

        # Cleanup got there first. The join waits and then finds no account.
        guest = signup(key)
        if seen:
            rpc(key, guest, "resume_v1")
        age(guest)
        request = Background()
        with Open(JOBS, "select removed from game.delete_idle_guests(100);") as cleanup:
            expect(cleanup.first == "1", "Cleanup did not take the idle guest")
            request.start(lambda: join(guest, f"Late {seen}"))
            queued("join_lobby_v1")
        expect(request.finish()[0] == DENIED and not exists(guest), "A deleted guest joined")
        expect(rpc(key, guest, "resume_v1") == DENIED and sync(key, guest, target) == DENIED, "A deleted guest's token still works")
        expect(one(f"count(*) from game.guest_activity where guest_id = '{guest[0]}'") == "0", "The deleted guest came back")
    expect(one(f"count(*) from game.members where lobby_id = '{target}'") == "5", "Unexpected roster")
    drop(target)

    # A request that has only touched the activity row so far is enough.
    job("guests")  # Clears the earlier guests, who lost their seats above
    guest = signup(key)
    rpc(key, guest, "resume_v1")
    age(guest)
    with Open(base.DB, f"update game.guest_activity set last_seen_at = clock_timestamp() where guest_id = '{guest[0]}' returning 1;"):
        job("guests")
        expect(one("processed + failed from game.job_runs where job = 'guests'") == "0", "Cleanup did not skip an active guest")
    expect(exists(guest), "Cleanup deleted an active guest")

    # A guest returns after cleanup listed them, while it is busy with another.
    first, second = signup(key), signup(key)
    age(first)
    age(second)
    request = Background()
    query(f"""create function public.w10_probe() returns trigger language plpgsql as $$ begin perform pg_sleep(3); return old; end $$;
      create trigger w10_probe before delete on auth.users for each row when (old.id = '{first[0]}') execute function public.w10_probe();""")
    try:
        request.start(lambda: job("guests") or True)
        for _ in range(40):
            if one("count(*) from pg_stat_activity where wait_event = 'PgSleep' and usename = 'homierun_jobs'") == "1":
                break
            time.sleep(0.05)
        else:
            raise RuntimeError("Cleanup did not reach the first guest")
        expect(rpc(key, second, "resume_v1")["code"] == "NOT_MEMBER", "A returning guest was refused")
        request.finish()
    finally:
        query("drop trigger w10_probe on auth.users; drop function public.w10_probe();")
    expect(exists(second) and not exists(first), "Cleanup deleted a guest who had just returned")

    # An open page that only refreshes its session is still active.
    guest = signup(key)
    age(guest)
    code, _ = base.request("/auth/v1/token?grant_type=refresh_token", key, None, {"refresh_token": guest[2]})
    expect(code == 200, "Could not refresh the session")
    job("guests")
    expect(exists(guest), "Cleanup deleted a guest who had just refreshed")


def main():
    found = shutil.which(sys.argv[1] if len(sys.argv) > 1 else "supabase")
    expect(found, "Pass the path to the pinned Supabase CLI")
    status = json.loads(subprocess.check_output([str(Path(found).resolve()), "status", "-o", "json"],
                                                text=True, stderr=subprocess.DEVNULL, cwd=base.ROOT))
    expect(status.get("API_URL") == base.BASE, "Run against this checkout's local stack only")
    key = status.get("PUBLISHABLE_KEY") or status["ANON_KEY"]
    expect(one("count(*) from game.lobbies") == "0", "Start from a reset database")
    limits = one("format('%L, %s', is_open, max_live) from game.admission")
    schedule = json.loads(one("""json_agg(json_build_array(jobname, schedule, command) order by jobid)
      from cron.job where username = 'homierun_jobs'"""))
    try:
        query("select game.set_admission(true, 100);")
        check_cron(key)
        print("PASS: pg_cron ran every job as the job role and cleared due work nobody touched")
        check_alert()
        print("PASS: an alert reaches the log and the job role reads no table")
        check_fallback()  # Leaves nothing scheduled
        print("PASS: the postgres fallback replaces the schedule, runs with its own limits and purges only our history")
        guests = [signup(key) for _ in range(6)]
        check_sweeps(key, guests)
        print("PASS: two sweeps, a sweep against a heartbeat, a match cancel and a lobby cancel, in both orders")
        check_minute()
        print("PASS: a broken or stopped half of the minute job leaves the other half working and correctly reported")
        check_backlog()
        print("PASS: one run clears 200,000 expired receipts and health reports them")
        check_admission(key, guests)
        print("PASS: two starts for one slot, retries while full and closed, a switch that cannot get the lock, the switch against a start in both orders")
        check_guests(key, guests)
        print("PASS: guest cleanup against a join in both orders, deleted tokens refused, a refreshed session kept")
    finally:
        ids = ",".join(f"'{a}'" for a in accounts) or "null"
        query(f"""delete from game.lobbies where id in (select lobby_id from game.members where guest_id in ({ids}));
          delete from auth.users where id in ({ids}) and is_anonymous; select game.set_admission({limits});""")
        base.run(JOBS, "".join(f"select cron.schedule('{n}', '{s}', '{c}');" for n, s, c in schedule))


if __name__ == "__main__":
    main()
