begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
\ir fixtures.psql
select no_plan();

select clock_test.make_lobby(1, 3);
select clock_test.make_match(k, 4) from generate_series(2, 9) k;
create function pg_temp.input(p_changes jsonb default '{}') returns jsonb language sql immutable
  return jsonb_build_object('requestId', scoring_test.uuid(4, 1), 'lobbyId', clock_test.lobby(1),
    'knownRevision', null, 'roundIndex', null) || p_changes;
create function pg_temp.fresh(p_changes jsonb default '{}', p_age numeric default 0) returns jsonb language sql volatile
  return jsonb_build_object('fixId', gen_random_uuid(), 'lat', 0, 'lng', 0, 'accuracyM', 5,
    'capturedAt', game.wire_time(clock_timestamp() - p_age * interval '1 second')) || p_changes;
create function pg_temp.sync(p_fix jsonb) returns jsonb language sql
  return scoring_test.rpc('sync_v1', clock_test.guest(1, 2), pg_temp.input(jsonb_build_object('fix', p_fix)));
create function pg_temp.member(k integer, i integer) returns game.members language sql volatile
  return (select m from game.members m where m.seat_id = clock_test.seat(k, i));
create function pg_temp.fixes(k integer) returns bigint language sql volatile return (
  select count(*) from game.latest_fixes f join game.matches m on m.id = f.match_id where m.lobby_id = clock_test.lobby(k));

-- Input shapes. A refused body stores nothing.
select is(scoring_test.rpc('sync_v1', clock_test.guest(1, 2), body), '{"ok":false,"code":"INVALID_INPUT"}', 'Refused: ' || coalesce(body::text, 'null'))
from (values (null::jsonb), ('[1]'), (pg_temp.input() - 'knownRevision'), (pg_temp.input() - 'roundIndex'),
  (pg_temp.input() - 'lobbyId'), (pg_temp.input('{"role":"hider"}')), (pg_temp.input('{"seatId":"20000000-0000-4000-8000-000000000101"}')),
  (pg_temp.input('{"serverNow":"2026-01-01T10:00:00.000Z"}')), (pg_temp.input('{"knownRevision":-1}')),
  (pg_temp.input('{"knownRevision":1.5}')), (pg_temp.input('{"knownRevision":9007199254740992}')), (pg_temp.input('{"knownRevision":"1"}')),
  (pg_temp.input('{"roundIndex":0}')), (pg_temp.input('{"roundIndex":11}')), (pg_temp.input('{"roundIndex":1e300}')),
  (pg_temp.input('{"fix":null}')), (pg_temp.input('{"fix":[]}')), (pg_temp.input('{"fix":{}}'))) v(body);
select is(pg_temp.sync(pg_temp.fresh(change::jsonb)), '{"ok":false,"code":"INVALID_INPUT"}', 'Impossible reading: ' || change)
from unnest(array['{"lat":90.0001}', '{"lat":-91}', '{"lng":180.5}', '{"lng":-181}', '{"lat":"0"}', '{"lat":null}', '{"lat":1e400}', '{"lat":1e-400}', '{"lng":1e-400}',
  '{"accuracyM":0}', '{"accuracyM":-5}', '{"accuracyM":1e400}', '{"accuracyM":1e-400}', '{"accuracyM":null}', '{"fixId":"1"}',
  '{"speed":1}', '{"capturedAt":"2026-02-30T10:00:00.000Z"}', '{"capturedAt":"2026-01-01T10:00:00Z"}',
  '{"capturedAt":"2026-01-01T10:00:00.000+02:00"}', '{"capturedAt":"infinity"}', '{"capturedAt":1767261600000}']) change;
select is(scoring_test.rpc('sync_v1', clock_test.guest(2, 1), pg_temp.input()), '{"ok":false,"code":"NOT_MEMBER"}', 'Other lobbies stay hidden');
select is(scoring_test.rpc('sync_v1', gen_random_uuid(), pg_temp.input()), '{"ok":false,"code":"FORBIDDEN"}', 'Deleted accounts are refused');

-- Waiting room
select is(scoring_test.rpc('sync_v1', clock_test.guest(1, 2), pg_temp.input()) - 'serverNow', jsonb_build_object('ok', true,
  'deadline', null, 'revision', 10, 'tracking', 'good', 'snapshot', clock_test.view(1, 2)), 'A null revision fetches everything');
select is(scoring_test.rpc('sync_v1', clock_test.guest(1, 2), pg_temp.input('{"knownRevision":10}')) - 'serverNow',
  '{"ok":true,"deadline":null,"revision":10,"tracking":"good","snapshot":null}', 'A current revision fetches nothing');
select is(scoring_test.rpc('sync_v1', clock_test.guest(1, 2), pg_temp.input('{"knownRevision":9}')) -> 'snapshot', clock_test.view(1, 2),
  'An old revision fetches everything');
select is(scoring_test.rpc('sync_v1', clock_test.guest(1, 2), pg_temp.input('{"roundIndex":1}')), '{"ok":false,"code":"PHASE_CHANGED"}',
  'No round is live yet');
create function pg_temp.age_ready() returns void language sql as $$
  update game.members set ready_fix_at = now() - interval '1 minute', capture_watermark = null, withdrawn_at = null
    where lobby_id = clock_test.lobby(1) $$;
create function pg_temp.refreshed() returns boolean language sql volatile
  return (pg_temp.member(1, 2)).ready_fix_at > now() - interval '5 seconds';
select pg_temp.age_ready();
select is(scoring_test.rpc('sync_v1', clock_test.guest(1, 2), pg_temp.input()) ->> 'tracking', 'stale', 'An empty heartbeat refreshes no reading');
select ok(not pg_temp.refreshed(), 'Readiness still ages');
select is(pg_temp.sync(pg_temp.fresh('{"fixId":"50000000-0000-4000-8000-000000000001"}')) ->> 'tracking', 'good', 'A good reading is acknowledged');
select ok(pg_temp.refreshed(), 'A good reading keeps readiness fresh');
select pg_temp.age_ready();
select pg_temp.sync(pg_temp.fresh('{"fixId":"50000000-0000-4000-8000-000000000001"}'));
select ok(not pg_temp.refreshed(), 'The same reading does not count again');
select is(pg_temp.sync(pg_temp.fresh('{"accuracyM":12.6}')) ->> 'tracking', 'weak', 'A poor reading is reported');
select ok(not pg_temp.refreshed(), 'A poor reading does not keep readiness fresh');
select pg_temp.sync(pg_temp.fresh('{"lat":0.00178}')); -- 196.8 m, 5 m accuracy
select ok(not pg_temp.refreshed(), 'Nor does one near the edge');
select pg_temp.sync(pg_temp.fresh('{}', 10.5)), pg_temp.sync(pg_temp.fresh('{}', -3));
select ok(not pg_temp.refreshed(), 'Nor does an old or future one');
update game.members set ready_version = null, ready_fix_at = null where seat_id = clock_test.seat(1, 2);
select is(pg_temp.sync(pg_temp.fresh()) ->> 'tracking', 'off', 'A player who is not ready is not tracked');
select ok(m.ready_version is null and m.ready_fix_at is null, 'A heartbeat cannot make anyone ready') from pg_temp.member(1, 2) m;
select is(scoring_test.revision(1), 10::bigint, 'Heartbeats never change the public revision');
update game.members set heartbeat_at = '2026-01-01' where lobby_id = clock_test.lobby(1);
update game.lobbies set created_at = now() - interval '100 minutes', expires_at = now() + interval '1 minute' where id = clock_test.lobby(1);
select scoring_test.rpc('sync_v1', clock_test.guest(1, 2), pg_temp.input());
select is((select count(*) from game.members where lobby_id = clock_test.lobby(1) and heartbeat_at > now() - interval '1 minute'), 1::bigint, 'One heartbeat');
select is(expires_at, created_at + interval '2 hours', 'A lobby lasts two hours at most') from game.lobbies where id = clock_test.lobby(1);
update game.lobbies set expires_at = now() where id = clock_test.lobby(1);
select is(scoring_test.rpc('sync_v1', clock_test.guest(1, 2), pg_temp.input()) #>> '{snapshot,phase}', 'cancelled', 'An expired lobby closes');
update game.rate_buckets set hits = 60 where guest_id = clock_test.guest(1, 2);
select is(scoring_test.rpc('sync_v1', clock_test.guest(1, 2), pg_temp.input()) ->> 'code', 'RATE_LIMITED', 'Throttled');

-- Phase and round. The due transition is kept when the command is refused.
set local role homierun_engine;
select is(scoring_test.sync(2, 1, 10, scoring_test.fix(2, 10, 0), null) ->> 'code', 'PHASE_CHANGED', 'No readings during dispersal');
select is(scoring_test.sync(2, 1, 10, scoring_test.fix(2, 10, 0), 1) ->> 'code', 'PHASE_CHANGED', 'Not even for the first round');
select is(scoring_test.sync(2, 1, 10, null, null) -> 'tracking', 'null', 'Tracking does not apply during dispersal');
select is(scoring_test.sync(2, 1, 30, null, null, 11) #>> '{snapshot,roundIndex}', '1', 'The heartbeat at the deadline opens round one');
select is(scoring_test.sync(2, 1, 31, scoring_test.fix(2, 31, 0), 2) ->> 'code', 'PHASE_CHANGED', 'A round that has not started');
select is(scoring_test.sync(2, 1, 31, scoring_test.fix(2, 31, 0), null) ->> 'code', 'PHASE_CHANGED', 'A reading must name its round');
select is(pg_temp.fixes(2), 0::bigint, 'Refused readings are discarded');
select is(scoring_test.sync(2, 1, 330, scoring_test.fix(2, 329, 0), 1), '{"ok":false,"code":"PHASE_CHANGED"}', 'Round one is over');
select is(clock_test.phase(2), 'intermission 1 00:06:00', 'The transition was kept');
select is(pg_temp.fixes(2), 0::bigint, 'The late reading was not');
select is(scoring_test.sync(2, 1, 340, scoring_test.fix(2, 340, 0), null) ->> 'code', 'PHASE_CHANGED', 'No readings during a break');
select is(scoring_test.sync(2, 1, 360, scoring_test.fix(2, 360, 0), 2) ->> 'tracking', 'good', 'Round two accepts readings from its start');
select is(scoring_test.sync(2, 1, 5000, null, 2) ->> 'code', 'PHASE_CHANGED', 'A finished match has no live round');
select is(scoring_test.sync(2, 1, 5000, null, null) #>> '{snapshot,phase}', 'finished', 'Results follow');

-- One reading at a time
select game.advance(clock_test.lobby(3), clock_test.at(3, 30));
create function pg_temp.stored(p_label text, p_receipt numeric, p_captured numeric) returns text language sql
  return (select case when f.captured_at = clock_test.at(3, p_captured) and f.received_at = clock_test.at(3, p_receipt)
      and c.last_qualified_at = f.received_at then ok(true, p_label) else ok(false, p_label || ': ' || f::text) end
    from game.latest_fixes f join game.coverage c on c.match_id = f.match_id and c.seat_id = f.seat_id
    where f.seat_id = clock_test.seat(3, 1));
select is(scoring_test.sync(3, 1, 31, scoring_test.fix(3, 29.999, 0)) -> 'tracking', 'null', 'Captured before the round began');
select is(pg_temp.fixes(3), 0::bigint, 'So it is ignored');
select is(scoring_test.sync(3, 1, 40, null) -> 'tracking', 'null', 'No warning for the first ten seconds');
select is(scoring_test.sync(3, 1, 40.001, null) ->> 'tracking', 'stale', 'Then a warning');
select is(scoring_test.sync(3, 1, 41, scoring_test.fix(3, 30, 0)) ->> 'tracking', 'stale', '11 s old');
select is(pg_temp.fixes(3), 0::bigint, 'Too old to use');
select scoring_test.sync(3, 1, 41, scoring_test.fix(3, 31, 0));
select pg_temp.stored('Exactly 10 s old is usable', 41, 31);
select scoring_test.sync(3, 1, 42, scoring_test.fix(3, 44.001, 0));
select pg_temp.stored('Over 2 s ahead is not', 41, 31);
select scoring_test.sync(3, 1, 42, scoring_test.fix(3, 44, 0, 5, scoring_test.uuid(5, 1)));
select pg_temp.stored('Exactly 2 s ahead is', 42, 44);
select is(scoring_test.sync(3, 1, 45, scoring_test.fix(3, 45, 0, 5, scoring_test.uuid(5, 1))) ->> 'tracking', 'good', 'A known ID is acknowledged');
select pg_temp.stored('But stores and counts nothing', 42, 44);
select scoring_test.sync(3, 1, 45, scoring_test.fix(3, 44, 0));
select pg_temp.stored('Nor does an equal capture time', 42, 44);
select scoring_test.sync(3, 1, 45, scoring_test.fix(3, 43, 0));
select pg_temp.stored('Nor an earlier one', 42, 44);
select is(scoring_test.sync(3, 1, 54, null) ->> 'tracking', 'good', '10 s after capture');
select is(scoring_test.sync(3, 1, 54.001, null) ->> 'tracking', 'stale', 'Past 10 s');
select is(scoring_test.sync(3, 1, 55, scoring_test.fix(3, 55, 0, 12.5)) ->> 'tracking', 'good', 'Accuracy at the limit');
select is(scoring_test.sync(3, 1, 58, scoring_test.fix(3, 58, 0, 12.501)) ->> 'tracking', 'weak', 'Accuracy past the limit');
select is(c.last_qualified_at, clock_test.at(3, 55), 'A poor reading is no coverage') from game.coverage c where c.seat_id = clock_test.seat(3, 1);
select is(scoring_test.sync(3, 1, 329.5, scoring_test.fix(3, 330, 0)) ->> 'tracking', 'stale', 'Captured at the deadline belongs to nobody');
select is(scoring_test.revision(3), 12::bigint, 'Readings never change the public revision');

-- Withdrawal and return
select game.advance(clock_test.lobby(4), clock_test.at(4, 30));
select scoring_test.sync(4, 1, 40, scoring_test.fix(4, 40, 0)), scoring_test.stop(4, 1, 45, 1);
select is(scoring_test.sync(4, 1, 46, scoring_test.fix(4, 44, 0)) ->> 'tracking', 'off', 'A delayed reading does not undo withdrawal');
select is(scoring_test.sync(4, 1, 46, scoring_test.fix(4, 45, 0)) ->> 'tracking', 'off', 'Nor one captured as it was sent');
select is(pg_temp.fixes(4), 0::bigint, 'Nothing is stored after withdrawal');
select is(scoring_test.sync(4, 1, 49, scoring_test.fix(4, 48, 0)) ->> 'tracking', 'good', 'A later reading resumes tracking');
select scoring_test.stop(4, 1, 50, 1);
select is(scoring_test.sync(4, 1, 51, null) ->> 'tracking', 'good', 'A late retry of the old stop does not withdraw again');
select scoring_test.stop(4, 1, 52, 2);
select is(scoring_test.sync(4, 1, 325, null) ->> 'tracking', 'off', 'Withdrawal lasts');
select is(scoring_test.sync(4, 1, 335, null, null) ->> 'tracking', 'off', 'Also through a break');
reset role;

create function pg_temp.break_fix() returns trigger language plpgsql as $$ begin raise 'position 0 0'; end $$;
create trigger broken before update on game.members for each row execute function pg_temp.break_fix();
select throws_ok(format('select scoring_test.rpc(%L, %L, %L)', 'sync_v1', clock_test.guest(5, 1), pg_temp.input(jsonb_build_object('lobbyId', clock_test.lobby(5)))),
  'PT503', 'UNAVAILABLE', 'An unexpected failure is hidden');
select * from finish();
rollback;
