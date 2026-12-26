begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
\ir fixtures.psql
select no_plan();

select clock_test.make_lobby(1, 3);
select clock_test.make_lobby(2, 3, '{"roundSeconds":[30,45]}');
select clock_test.make_lobby(3, 3, '{"startRadiusM":3000}');
select clock_test.make_lobby(4, 3, '{"startRadiusM":3000,"dispersalSeconds":90,"breakSeconds":[510,null,null,null]}');
select clock_test.make_lobby(5, 3, '{"taggerCount":2}');
select clock_test.make_lobby(6, 10, '{"taggerCount":3}');
select clock_test.make_lobby(7, 20, '{"taggerCount":19}');
select clock_test.make_lobby(8, 20, '{"taggerCount":4,"parkOutline":{"type":"Polygon",
  "coordinates":[[[-0.001,-0.01],[0.01,-0.01],[0.01,0.01],[-0.001,0.01],[-0.001,-0.01]]]}}');
select clock_test.make_lobby(9, 3);
select clock_test.make_lobby(10, 3, '{"taggerCount":3}');
select clock_test.make_lobby(11, 2);
select clock_test.make_match(12, 3);
select clock_test.make_lobby(13, 3);
select clock_test.make_lobby(14, 3);
select clock_test.make_lobby(15, 3);
select clock_test.make_lobby(16, 3);

create function pg_temp.go(k integer, p_request integer default 1, p_changes jsonb default '{}', i integer default 1)
returns jsonb language sql return clock_test.start(clock_test.guest(k, i), clock_test.command(k, p_request, p_changes));
create function pg_temp.fails(p_reply jsonb, p_code text, p_label text) returns text language sql
  return is(p_reply, jsonb_build_object('ok', false, 'code', p_code), p_label);
create function pg_temp.schedule(k integer) returns text language sql return (
  select string_agg(format('%s:%s-%s+%s', r.radius_m, extract(epoch from r.starts_at - m.anchor_at)::integer,
    extract(epoch from r.ends_at - m.anchor_at)::integer, r.break_seconds), ' ' order by r.round_index)
  from game.matches m join game.rounds r on r.match_id = m.id where m.lobby_id = clock_test.lobby(k));
create function pg_temp.untouched(k integer) returns boolean language sql return (
  select l.status = 'waiting' and l.revision = 10 and l.invite_digest is not null
    and not exists (select from game.matches where lobby_id = l.id)
    and not exists (select from game.request_keys where guest_id = clock_test.guest(k, 1))
  from game.lobbies l where l.id = clock_test.lobby(k));

-- Shape. No caller-supplied role, time or actor is ever accepted.
select pg_temp.fails(clock_test.start(clock_test.guest(1, 1), bad), 'INVALID_INPUT', 'Reject ' || coalesce(left(bad::text, 60), 'null'))
from (values (null::jsonb), ('null'), ('[]'), ('"x"'), ('{}'),
  (clock_test.command(1, 1) - 'expectedRevision'),
  (clock_test.command(1, 1, '{"now":"2026-01-01T00:00:00.000Z"}')),
  (clock_test.command(1, 1, '{"taggers":[]}')),
  (clock_test.command(1, 1) - 'requestId' || '{"role":"tagger"}'),
  (clock_test.command(1, 1, '{"requestId":"not-a-uuid"}')),
  (clock_test.command(1, 1, '{"requestId":7}')),
  (clock_test.command(1, 1, '{"lobbyId":null}')),
  (clock_test.command(1, 1, '{"settingsVersion":"1"}')),
  (clock_test.command(1, 1, '{"settingsVersion":1.5}')),
  (clock_test.command(1, 1, '{"settingsVersion":-1}')),
  (clock_test.command(1, 1, '{"settingsVersion":99999999999}')),
  (clock_test.command(1, 1, '{"expectedRevision":1e400}'))) v(bad);

-- Access and preconditions. Every refusal leaves the lobby and retry key alone.
select pg_temp.fails(clock_test.start(gen_random_uuid(), clock_test.command(1, 1)), 'FORBIDDEN', 'Unknown account');
select pg_temp.fails(clock_test.start(clock_test.guest(2, 1), clock_test.command(1, 1)), 'NOT_MEMBER', 'Leader of another lobby');
select pg_temp.fails(clock_test.start(clock_test.guest(1, 1), clock_test.command(99, 1)), 'NOT_MEMBER', 'Unknown lobby looks the same');
select pg_temp.fails(pg_temp.go(1, 1, '{}', 2), 'FORBIDDEN', 'Only the leader can start');
select pg_temp.fails(pg_temp.go(1, 1, '{"settingsVersion":2}'), 'STALE_VERSION', 'Exact settings version');
select pg_temp.fails(pg_temp.go(1, 1, '{"expectedRevision":9}'), 'STALE_VERSION', 'Older revision');
select pg_temp.fails(pg_temp.go(1, 1, '{"expectedRevision":11}'), 'STALE_VERSION', 'Newer revision');
update game.members set ready_fix_at = clock_timestamp() - interval '11 seconds' where seat_id = clock_test.seat(1, 3);
select pg_temp.fails(pg_temp.go(1), 'NOT_READY', 'Preflight older than 10 s');
update game.members set ready_fix_at = null, ready_version = null where seat_id = clock_test.seat(1, 3);
select pg_temp.fails(pg_temp.go(1), 'NOT_READY', 'Someone is not ready');
select ok(pg_temp.untouched(1), 'Refusals roll back the claim and change nothing');
select pg_temp.fails(pg_temp.go(10), 'NOT_READY', 'As many taggers as players');
select pg_temp.fails(pg_temp.go(11), 'NOT_READY', 'Two players');
update game.lobbies set expires_at = clock_timestamp() where id = clock_test.lobby(9);
select pg_temp.fails(pg_temp.go(9), 'NOT_MEMBER', 'An expired lobby is gone');

-- The same request ID works once the problem is fixed.
update game.members set ready_fix_at = clock_timestamp(), ready_version = 1 where seat_id = clock_test.seat(1, 3);
create temporary table started on commit drop as select pg_temp.go(1) as r;
select ok(r -> 'ok' = 'true' and r -> 'revision' = '11' and r -> 'tracking' = 'null'
  and r -> 'deadline' = r #> '{snapshot,deadline}' and r #>> '{snapshot,phase}' = 'dispersal'
  and r #>> '{snapshot,selfSeatId}' = clock_test.seat(1, 1)::text, 'Return the dispersal snapshot') from started;
select ok(r::text !~ 'tagger"|hider|outcome|eligible|ready|role', 'Not even the leader learns a role') from started;
select ok(l.status = 'playing' and l.invite_digest is null and l.code_digest is null and l.settings = clock_test.settings()
  and l.expires_at = m.anchor_at + interval '1027 seconds' + interval '24 hours'
  and m.ruleset_version = 'v1' and m.revealed_at is null and m.round_index is null
  and m.anchor_at = date_trunc('milliseconds', m.anchor_at) and clock_timestamp() - m.anchor_at < interval '10 seconds'
  and gis.st_astext(m.center::gis.geometry) = 'POINT(0 0)', 'Freeze settings, revoke the invite and anchor to the database clock')
  from game.lobbies l join game.matches m on m.lobby_id = l.id where l.id = clock_test.lobby(1);
select is((select count(*) from game.coverage c join game.matches m on m.id = c.match_id
  where m.lobby_id = clock_test.lobby(1) and c.round_samples = 0 and not c.insufficient), 4::bigint, 'Coverage for each seat and the tagger stream');
select ok(not exists (select from game.members where lobby_id = clock_test.lobby(1)
  and (ready_fix_at is not null or not participating)), 'Discard preflight receipts, keep the roster');

-- Retries
create temporary table roles on commit drop as select * from game.assignments where lobby_id = clock_test.lobby(1);
select is(pg_temp.go(1) -> 'snapshot', r -> 'snapshot', 'A lost response is recovered') from started;
select pg_temp.fails(pg_temp.go(1, 1, '{"expectedRevision":11}'), 'REQUEST_CONFLICT', 'Same ID, different payload');
select pg_temp.fails(pg_temp.go(1, 2, '{"expectedRevision":11}'), 'PHASE_CHANGED', 'A second start is refused');
select ok((select count(*) from game.matches where lobby_id = clock_test.lobby(1)) = 1
  and not exists (table roles except select * from game.assignments)
  and (select revision from game.lobbies where id = clock_test.lobby(1)) = 11, 'Retries never reassign or duplicate');
select is((select lobby_id from game.request_keys where guest_id = clock_test.guest(1, 1)), clock_test.lobby(1), 'Receipt points at the lobby');
select game.advance(clock_test.lobby(1), clock_test.at(1, 400));
select ok(s ->> 'phase' = 'active' and s -> 'roundIndex' = '2' and s -> 'revision' = '12', 'A late retry reads current state')
  from (select pg_temp.go(1) -> 'snapshot' as s) x;

-- Fixture schedules, as persisted
select is(pg_temp.schedule(1), '200.000:30-330+30 170.000:360-600+26 144.500:626-806+22 122.825:828-948+19 104.401:967-1027+0',
  'Default schedule, every row');
select pg_temp.go(k) from generate_series(2, 8) k;
select is(pg_temp.schedule(2), '200.000:30-60+30 170.000:90-135+0', 'Custom [30,45]');
select is(pg_temp.schedule(3), '3000.000:30-330+450 2550.000:780-1020+383 2167.500:1403-1583+326 1842.375:1909-2029+277 1566.019:2306-2366+0',
  '3 km breaks of 450, 383, 326 and 277 s in 39:26');
select is(pg_temp.schedule(4), '3000.000:90-390+510 2550.000:900-1140+383 2167.500:1523-1703+326 1842.375:2029-2149+277 1566.019:2426-2486+0',
  '90 s dispersal and 60 s on the first break add 120 s');
select ok(m.park_outline is not null and (select count(*) from game.rounds r where r.match_id = m.id and r.clipped_zone is not null) = 5,
  'Freeze the park outline and every clipped zone') from game.matches m where lobby_id = clock_test.lobby(8);

-- Exact role counts
select is((select format('%s of %s', count(*) filter (where role = 'tagger'), count(distinct seat_id))
  from game.assignments where lobby_id = clock_test.lobby(k)), want, 'Exactly ' || want)
  from (values (5, '2 of 3'), (6, '3 of 10'), (7, '19 of 20'), (8, '4 of 20')) v(k, want);
-- Undo and repeat one start from the same seed. random() would draw the same
-- tagger every time. Missing a seat 60 times running has odds near 1e-10.
create function pg_temp.draw() returns uuid language plpgsql as $$
begin
  perform setseed(0.25);
  perform pg_temp.go(13);
  raise exception using errcode = 'HR999',
    message = (select seat_id from game.assignments where lobby_id = clock_test.lobby(13) and role = 'tagger');
exception when sqlstate 'HR999' then return sqlerrm::uuid;
end $$;
select is((select count(distinct pg_temp.draw()) from generate_series(1, 60)), 3::bigint,
  'Any player can be drawn, whatever the random() seed');
select ok(prosrc ~ 'gen_random_uuid\(\) as key' and prosrc !~* '\m(random|random_normal|setseed)\s*\(',
  'Sort keys come from the cryptographic source') from pg_proc where oid = 'game.clock_start(uuid,timestamptz)'::regprocedure;

-- A refused command still commits transitions that were due.
select pg_temp.fails(pg_temp.go(12, 1, '{"expectedRevision":11}'), 'PHASE_CHANGED', 'Starting an old match is refused');
select is(clock_test.phase(12), 'finished 5', 'Its elapsed deadlines were applied anyway');

-- Rate limit: 20 commands a minute, counted even when refused.
select pg_temp.go(14, i, '{"expectedRevision":0}') from generate_series(1, 20) i;
select ok(r ->> 'code' = 'RATE_LIMITED' and (r ->> 'retryAfterMs')::integer between 1 and 60000, 'Throttle with a delay')
  from pg_temp.go(14, 21) r;

-- A missing engine grant is our fault. Only require_guest may answer FORBIDDEN.
revoke select on game.rounds from homierun_engine;
select throws_ok('select pg_temp.go(16)', 'PT500', 'UNAVAILABLE', 'A missing privilege is not a player error');
grant select on game.rounds to homierun_engine;
select ok(pg_temp.untouched(16), 'Nothing was kept from the failed start');
select pg_temp.fails(clock_test.start(gen_random_uuid(), clock_test.command(16, 1)), 'FORBIDDEN', 'An unknown account still is');

-- Failures inside other packets' helpers stay private and leave no claim.
create or replace function game.zone_schedule(p_settings jsonb) returns table(round_index integer, radius_m numeric,
  clipped_zone gis.geometry, min_break_seconds integer, break_seconds integer, starts_offset_s integer, ends_offset_s integer)
  language sql set search_path = '' as $$ select 1, 200.0, null::gis.geometry, 0, 0, 30, 330 where false $$;
select pg_temp.fails(pg_temp.go(15), 'INVALID_INPUT', 'No schedule for invalid geometry');
create or replace function game.zone_schedule(p_settings jsonb) returns table(round_index integer, radius_m numeric,
  clipped_zone gis.geometry, min_break_seconds integer, break_seconds integer, starts_offset_s integer, ends_offset_s integer)
  language sql set search_path = '' as $$ select i, 200.0, null::gis.geometry, 0, 0, i * 100, i * 100 + 50 from generate_series(1, 5) i $$;
select throws_ok('select pg_temp.go(15)', 'PT500', 'UNAVAILABLE', 'An inconsistent schedule fails before commit, sanitized');
create or replace function game.zone_schedule(p_settings jsonb) returns table(round_index integer, radius_m numeric,
  clipped_zone gis.geometry, min_break_seconds integer, break_seconds integer, starts_offset_s integer, ends_offset_s integer)
  language plpgsql set search_path = '' as $$ begin raise exception 'center 12.34 secret'; end $$;
select throws_ok('select pg_temp.go(15)', 'PT500', 'UNAVAILABLE', 'Database messages never reach the client');
select ok(pg_temp.untouched(15), 'The lobby can still start');
select * from finish();
rollback;
