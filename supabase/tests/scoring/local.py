"""Opt-in W09 integration check. Run against the disposable local stack only.

Usage, from the project root: python supabase/tests/scoring/local.py [path/to/supabase]
Plays synthetic matches through REST with real guest sessions, races requests
on a held lobby lock, and checks every reply against src/contracts/responses.ts.
Needs the W05 and W06 migrations. Prints no secrets or identifiers.
"""
import importlib.util
import json
import shutil
import subprocess
import sys
import threading
import uuid
from pathlib import Path

CLOCK = Path(__file__).resolve().parents[1] / "clock"
spec = importlib.util.spec_from_file_location("clock_local", CLOCK / "local.py")
base = importlib.util.module_from_spec(spec)
sys.dont_write_bytecode = True
spec.loader.exec_module(base)
query, expect = base.query, base.expect

WAITING = "usename = 'authenticator' and (query like '%sync_v1%' or query like '%stop_tracking_v1%')"
replies = []


def now(offset=0.0):
    return query(f"select game.wire_time(clock_timestamp() + interval '{offset} seconds');")


def fix(lat=0.0, offset=0.0):
    return {"fixId": str(uuid.uuid4()), "lat": lat, "lng": 0, "accuracyM": 5, "capturedAt": now(offset)}


def one(sql):
    return query("select " + sql + ";")


class Player:
    def __init__(self, key, guest, lobby):
        self.key, (self.guest, self.token), self.lobby = key, guest, str(lobby)
        self.seat = one(f"seat_id from game.members where lobby_id='{lobby}' and guest_id='{self.guest}'")

    def call(self, name, **body):
        body = {"requestId": str(uuid.uuid4()), "lobbyId": self.lobby, **body}
        status, reply = base.request(f"/rest/v1/rpc/{name}", self.key, self.token, {"input": body})
        expect(status == 200, f"{name} returned HTTP {status}")
        replies.append((name, reply))
        return reply

    def sync(self, reading=None, round_index=None, known=None):
        return self.call("sync_v1", knownRevision=known, roundIndex=round_index, **({"fix": reading} if reading else {}))

    def stop(self, request=None):
        return self.call("stop_tracking_v1", requestId=request or str(uuid.uuid4()))

    def stored(self):
        return int(one(f"count(*) from game.latest_fixes where seat_id='{self.seat}'"))

    def samples(self):
        return int(one(f"round_samples from game.coverage where seat_id='{self.seat}'"))

    def cutoff(self):
        return one(f"withdrawn_at from game.members where seat_id='{self.seat}'")


def queued(lobby, calls, before_release=lambda: None):
    """Queue requests one by one behind a held lobby, then let them all go."""
    answers = [None] * len(calls)

    def run(index):
        answers[index] = calls[index]()

    threads = [threading.Thread(target=run, args=(i,)) for i in range(len(calls))]
    with base.Held(lobby) as held:
        for count, thread in enumerate(threads, 1):
            thread.start()
            held.wait_for(count, WAITING)
        before_release()
    for thread in threads:
        thread.join(timeout=20)
    expect(all(answers), "A queued request failed")
    return answers


def begin(key, guests):
    """Ready up through a heartbeat, start, and open round one."""
    lobby = base.make_lobby(guests[:3])
    players = [Player(key, guest, lobby) for guest in guests[:3]]
    query(f"update game.lobbies set settings = settings || '{{\"roundSeconds\":[300,240]}}' where id='{lobby}';")
    query(f"update game.members set ready_fix_at = now() - interval '1 minute' where lobby_id='{lobby}';")
    expect(base.start(key, players[0].token, base.command(lobby))[1] == {"ok": False, "code": "NOT_READY"}, "Stale readiness started a match")
    for player in players:
        expect(player.sync(fix())["tracking"] == "good", "A waiting heartbeat was not accepted")
    expect(one(f"count(*) from game.latest_fixes f join game.assignments a using (match_id, seat_id) where a.lobby_id='{lobby}'") == "0",
           "The waiting room stored a position")
    status, reply = base.start(key, players[0].token, base.command(lobby))
    expect(status == 200 and reply["ok"], "Fresh readiness did not start a match")
    expect(players[1].sync(fix(), None)["code"] == "PHASE_CHANGED", "Dispersal took a reading")
    # Round one opened three seconds ago and lasts five minutes.
    base.reschedule(lobby, -3)
    opened = players[0].sync()
    expect(opened["snapshot"]["phase"] == "active" and opened["revision"] == 12, "Round one did not open")
    roles = {p.seat: one(f"role from game.assignments where seat_id='{p.seat}'") for p in players}
    players.sort(key=lambda p: roles[p.seat], reverse=True)  # The tagger first
    return lobby, players


def view(reply):
    return {k: v for k, v in reply.items() if k != "serverNow"}


def check_syncs(key, guests):
    lobby, (tagger, hider, other) = begin(key, guests)
    try:
        expect(base.request("/rest/v1/rpc/sync_v1", key, None, {"input": {}})[0] in (401, 403), "Signed-out sync was not refused")
        expect(Player(key, guests[3], lobby).sync()["code"] == "NOT_MEMBER", "Outsider could sync")

        same = fix()
        first, second = queued(lobby, [lambda: hider.sync(same, 1, 12)] * 2)
        expect(view(first) == view(second) and first["tracking"] == "good", "A retry got another answer")
        expect(hider.samples() == 1, "A concurrent retry counted twice")

        newer, older = fix(0.0, 0), fix(0.0009, -0.4)
        queued(lobby, [lambda: hider.sync(newer, 1, 12), lambda: hider.sync(older, 1, 12)])
        expect(one(f"fix_id from game.latest_fixes where seat_id='{hider.seat}'") == newer["fixId"], "An older reading replaced a newer one")

        # Both players complete the catch at the same moment.
        tagger.sync(fix(), 1, 12)
        hider.sync(fix(), 1, 12)
        base.time.sleep(2.1)
        a, b = fix(), fix()
        together = queued(lobby, [lambda: tagger.sync(a, 1, 12), lambda: hider.sync(b, 1, 12)])
        expect(one(f"string_agg(reason, ' ') from game.outcomes where seat_id='{hider.seat}'") == "caught", "Expected exactly one catch")
        expect(view(together[0]) == view(together[1]) == view(other.sync(fix(0.001), 1, 12)), "A catch showed before the reveal")
        expect(one(f"revision from game.lobbies where id='{lobby}'") == "12", "A sealed catch changed the revision")

        # An old-round reading waits for the lock across the deadline.
        ends = base.reschedule(lobby, 3)
        late = fix()
        stale, fresh = queued(lobby, [lambda: other.sync(late, 1, 12), lambda: tagger.sync()], lambda: base.outlast(ends))
        expect(stale == {"ok": False, "code": "PHASE_CHANGED"}, "An old-round reading was accepted")
        expect(fresh["snapshot"]["phase"] == "intermission" and fresh["revision"] == 13, "The transition was not kept exactly once")
        expect(other.stored() == 0, "An old-round reading was stored")
        roster = {m["seatId"]: m for m in fresh["snapshot"]["roster"]}
        expect(roster[hider.seat]["outcome"] == "caught" and roster[tagger.seat]["role"] == "tagger", "The reveal is wrong")

        base.reschedule(lobby, -1)
        expect(other.sync(fix(0.001), 2)["tracking"] == "good", "Round two refused a reading")
        spectator = hider.sync(fix(0.001), 2)
        expect(spectator["tracking"] is None and spectator["snapshot"]["eligible"] is False and hider.stored() == 0, "A spectator was tracked")
        base.reschedule(lobby, -1)
        done = other.sync()
        expect(done["snapshot"]["phase"] == "finished", "The match did not finish")
        expect(view(other.call("resume_v1")) == view(done), "Resume did not show the same results")
        status, reply = base.request("/rest/v1/rpc/resume_v1", key, other.token, {"input": {"requestId": str(uuid.uuid4())}})
        expect((status, reply) == (200, {"ok": False, "code": "NOT_MEMBER"}), "Results count as a current lobby")
    finally:
        query(f"delete from game.lobbies where id='{lobby}';")


def check_stops(key, guests):
    lobby, (tagger, hider, _) = begin(key, guests)
    try:
        delayed = fix()
        base.time.sleep(0.2)
        hider.sync(fix(), 1, 12)
        request = str(uuid.uuid4())
        first, second = queued(lobby, [lambda: hider.stop(request)] * 2)
        expect(view(first) == view(second) and first["tracking"] == "off" and first["snapshot"]["phase"] == "active", "Repeated stops differ")
        expect(hider.stored() == 0 and one(f"count(*) from game.request_keys where request_id='{request}'") == "1", "Stop was not applied once")
        cutoff = hider.cutoff()
        expect(hider.sync(delayed, 1, 12)["tracking"] == "off" and hider.stored() == 0, "An old reading undid the withdrawal")

        # The player shares again before a late copy of the old stop arrives.
        base.time.sleep(0.1)
        expect(hider.cutoff() == cutoff and hider.sync(fix(), 1, 12)["tracking"] == "good", "A new reading was refused")
        again, _ = queued(lobby, [lambda: hider.stop(request), lambda: hider.sync(None, 1, 12)])
        expect(again["tracking"] == "good" and hider.stored() == 1, "A late retry withdrew the player again")

        # Sync and stop from one player, in both orders. Withdrawal wins.
        for stop_first in (True, False):
            base.time.sleep(0.1)
            expect(tagger.sync(fix(), 1, 12)["tracking"] == "good", "Tracking did not resume")
            reading = fix()
            calls = [lambda: tagger.sync(reading, 1, 12), lambda: tagger.stop()]
            queued(lobby, calls[::-1] if stop_first else calls)
            expect(tagger.stored() == 0 and tagger.cutoff() != "", "A racing reading survived the withdrawal")

        # Stop and sync wait across the deadline together.
        ends = base.reschedule(lobby, 3)
        late = fix()
        stopped, stale = queued(lobby, [lambda: hider.stop(), lambda: tagger.sync(late, 1, 12)], lambda: base.outlast(ends))
        expect(stopped["snapshot"]["phase"] == "intermission" and stopped["tracking"] == "off", "Stop missed the due transition")
        expect(stale["code"] == "PHASE_CHANGED" and tagger.stored() == 0, "A late reading was accepted")
        expect(one(f"revision from game.lobbies where id='{lobby}'") == "13", "The deadline was applied more than once")
    finally:
        query(f"delete from game.lobbies where id='{lobby}';")


def main():
    found = shutil.which(sys.argv[1] if len(sys.argv) > 1 else "supabase")
    expect(found, "Pass the path to the pinned Supabase CLI")
    status = json.loads(subprocess.check_output([str(Path(found).resolve()), "status", "-o", "json"],
                                                text=True, stderr=subprocess.DEVNULL, cwd=base.ROOT))
    expect(status.get("API_URL") == base.BASE, "Run against this checkout's local stack only")
    key = status.get("PUBLISHABLE_KEY") or status["ANON_KEY"]
    guests = []
    try:
        for _ in range(4):
            code, data = base.request("/auth/v1/signup", key)
            expect(code == 200 and data["user"]["is_anonymous"], "Local anonymous signup failed")
            guests.append((uuid.UUID(data["user"]["id"]), data["access_token"]))
        check_syncs(key, guests)
        print("PASS: ready heartbeat, start, raced retries, reordered readings, raced catch, late reading, reveal, spectator, results")
        check_stops(key, guests)
        print("PASS: repeated stop, delayed reading, late stop retry, sync against stop in both orders, stop across a deadline")
        lines = "\n".join("\t".join((name, (r["snapshot"] or {}).get("phase", "unchanged") if r["ok"] else r["code"], json.dumps(r)))
                          for name, r in replies)
        print("PASS:", base.run(["node", str(CLOCK / "validate.mjs")], lines))
    finally:
        for guest, _ in guests:
            query(f"delete from auth.users where id='{guest}' and is_anonymous;")


if __name__ == "__main__":
    main()
