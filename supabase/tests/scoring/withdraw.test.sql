begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
\ir fixtures.psql
select no_plan();

select clock_test.make_lobby(1, 3);
select clock_test.make_lobby(2, 3);
select clock_test.make_match(k, 4) from generate_series(3, 7) k;
create function pg_temp.member(k integer, i integer) returns game.members language sql volatile
  return (select m from game.members m where m.seat_id = clock_test.seat(k, i));
create function pg_temp.input(p_changes jsonb default '{}') returns jsonb language sql immutable
  return jsonb_build_object('requestId', scoring_test.uuid(4, 1), 'lobbyId', clock_test.lobby(1)) || p_changes;

-- Input shapes
select is(scoring_test.rpc(name, clock_test.guest(1, 1), body), '{"ok":false,"code":"INVALID_INPUT"}', name || ' refuses ' || coalesce(body::text, 'null'))
  from unnest(array['resume_v1', 'stop_tracking_v1']) name
  cross join (values (null::jsonb), ('[]'), ('{}'), (pg_temp.input('{"role":"tagger"}')), (pg_temp.input('{"requestId":"x"}')),
    (pg_temp.input('{"lobbyId":null}')), (pg_temp.input('{"lobbyId":7}')), (pg_temp.input('{"serverNow":"2026-01-01T10:00:00.000Z"}'))) v(body);
select is(scoring_test.rpc('stop_tracking_v1', clock_test.guest(1, 1), pg_temp.input() - 'lobbyId') ->> 'code',
  'INVALID_INPUT', 'Stop names its lobby');

-- Access
select is(scoring_test.rpc(name, clock_test.guest(2, 1), pg_temp.input()), '{"ok":false,"code":"NOT_MEMBER"}',
  name || ' hides other lobbies') from unnest(array['resume_v1', 'stop_tracking_v1']) name;
select is(scoring_test.rpc(name, gen_random_uuid(), pg_temp.input()), '{"ok":false,"code":"FORBIDDEN"}',
  name || ' refuses a deleted account') from unnest(array['resume_v1', 'stop_tracking_v1']) name;
select is(scoring_test.rpc('resume_v1', clock_test.guest(1, 1), pg_temp.input('{"lobbyId":"10000000-0000-4000-8000-000000009999"}')) ->> 'code',
  'NOT_MEMBER', 'Unknown lobbies look the same');

-- Resume
select is(r - 'serverNow', jsonb_build_object('ok', true, 'deadline', null, 'revision', 10, 'tracking', 'good',
  'snapshot', clock_test.view(1, 2)), 'Resume finds the current lobby without its ID')
  from scoring_test.rpc('resume_v1', clock_test.guest(1, 2), pg_temp.input() - 'lobbyId') r;
select is(scoring_test.rpc('resume_v1', clock_test.guest(1, 2), pg_temp.input()) #>> '{snapshot,selfSeatId}',
  clock_test.seat(1, 2)::text, 'Resume accepts a known lobby');
update game.lobbies set expires_at = clock_timestamp() + interval '1 minute' where id = clock_test.lobby(1);
select scoring_test.rpc('resume_v1', clock_test.guest(1, 2), pg_temp.input());
select ok(expires_at > clock_timestamp() + interval '29 minutes', 'Activity keeps a waiting lobby open')
  from game.lobbies where id = clock_test.lobby(1);

-- Withdrawal in the waiting room
select is(scoring_test.rpc('stop_tracking_v1', clock_test.guest(1, 2), pg_temp.input()) - 'serverNow',
  jsonb_build_object('ok', true, 'deadline', null, 'revision', 11, 'tracking', 'off', 'snapshot', clock_test.view(1, 2)),
  'Stop returns the full envelope');
select ok(m.ready_version is null and m.ready_fix_at is null and m.withdrawn_at is not null, 'Readiness is revoked')
  from pg_temp.member(1, 2) m;
select is(clock_test.view(1, 1) #> '{roster,1,ready}', 'false', 'The room sees who is no longer ready');
create temporary table cutoff on commit drop as select withdrawn_at from pg_temp.member(1, 2);
select is(scoring_test.rpc('stop_tracking_v1', clock_test.guest(1, 2), pg_temp.input()) - 'serverNow',
  jsonb_build_object('ok', true, 'deadline', null, 'revision', 11, 'tracking', 'off', 'snapshot', clock_test.view(1, 2)),
  'A repeated stop answers alike without another revision');
select is((pg_temp.member(1, 2)).withdrawn_at, (select withdrawn_at from cutoff), 'A repeated stop keeps the cutoff');
select is(scoring_test.rpc('stop_tracking_v1', clock_test.guest(1, 2), pg_temp.input('{"lobbyId":"10000000-0000-4000-8000-000000000002"}')) ->> 'code',
  'NOT_MEMBER', 'Another lobby is refused before its request ID');
select is(scoring_test.rpc('stop_tracking_v1', clock_test.guest(1, 2), pg_temp.input('{"requestId":"40000000-0000-4000-8000-000000000002"}'))
  -> 'revision', '11', 'A new stop with nothing to revoke is not a public change');
select ok((pg_temp.member(1, 2)).withdrawn_at > (select withdrawn_at from cutoff), 'A new stop moves the cutoff');
select is((select count(*) from game.request_keys where lobby_id = clock_test.lobby(1)), 1::bigint, 'Only the stop that withdrew something is remembered');

-- Limits
update game.rate_buckets set hits = 60 where guest_id = clock_test.guest(1, 2);
select ok(r ->> 'code' = 'RATE_LIMITED' and (r ->> 'retryAfterMs')::integer between 1 and 60000, 'Resume is throttled')
  from scoring_test.rpc('resume_v1', clock_test.guest(1, 2), pg_temp.input()) r;
select is((select count(*) from generate_series(3, 90) n where
  (scoring_test.rpc('stop_tracking_v1', clock_test.guest(1, 2), pg_temp.input(jsonb_build_object('requestId', scoring_test.uuid(4, n)))) ->> 'ok')::boolean),
  88::bigint, 'Stop is never throttled');
select is((select count(*) from game.request_keys where guest_id = clock_test.guest(1, 2) and operation = 'stop_tracking_v1'),
  1::bigint, 'Endless stops store nothing');
truncate cutoff;
insert into cutoff select withdrawn_at from pg_temp.member(1, 2);
select scoring_test.rpc('stop_tracking_v1', clock_test.guest(1, 2), pg_temp.input());
select is((pg_temp.member(1, 2)).withdrawn_at, (select withdrawn_at from cutoff), 'Retrying the first stop still changes nothing');

-- Expiry
update game.lobbies set created_at = now() - interval '3 hours', expires_at = clock_timestamp() - interval '1 second' where id = clock_test.lobby(1);
select is(scoring_test.rpc('resume_v1', clock_test.guest(1, 1), pg_temp.input()) ->> 'code', 'NOT_MEMBER', 'An expired lobby cannot be resumed');
select is(scoring_test.rpc('stop_tracking_v1', clock_test.guest(1, 1), pg_temp.input()) #>> '{snapshot,phase}', 'cancelled',
  'The next command closes an expired lobby');

-- Withdrawal during play
set local role homierun_engine;
select game.advance(clock_test.lobby(k), clock_test.at(k, 30)) from generate_series(3, 6) k;
select clock_test.add_evidence(3, 1);
update game.coverage set round_samples = 4, last_qualified_at = clock_test.at(3, 40)
  where match_id = (select id from game.matches where lobby_id = clock_test.lobby(3));
select is(scoring_test.stop(3, 1, 45, 1) - 'serverNow', jsonb_build_object('ok', true, 'deadline', '2026-01-01T10:05:30.000Z',
  'revision', 12, 'tracking', 'off', 'snapshot', clock_test.view(3, 1)), 'Stop during play returns the full envelope and no new revision');
select is(clock_test.evidence(3), 7::bigint, 'One position, one pair and one exit are gone');
select is(scoring_test.stop(3, 2, 46, 1) ->> 'tracking', 'off', 'A tagger gets the same answer');
select is(clock_test.evidence(3), 4::bigint, 'Every pair with that tagger is gone');
select is((select count(*) from game.coverage where round_samples = 4 and last_qualified_at = clock_test.at(3, 40)), 5::bigint,
  'Coverage keeps its last receipt');
select is(scoring_test.sync(3, 1, 46.5, scoring_test.fix(3, 47, 0)) ->> 'tracking', 'off', 'A reading stamped up to 2 s after the stop may predate it');
select is((select count(*) from game.latest_fixes where seat_id = clock_test.seat(3, 1)), 0::bigint, 'And is not stored');
select scoring_test.stop(3, 1, 60, 1);
select is((pg_temp.member(3, 1)).withdrawn_at, clock_test.at(3, 45), 'A late retry leaves the cutoff alone');
update game.members set capture_watermark = clock_test.at(3, 72) where seat_id = clock_test.seat(3, 3);
select scoring_test.stop(3, 3, 71, 1);
select is((pg_temp.member(3, 3)).withdrawn_at, clock_test.at(3, 72), 'The cutoff covers a reading stamped slightly ahead');

-- Transitions commit with the reply, and results stay readable
select is(scoring_test.stop(4, 1, 330, 1) #>> '{snapshot,phase}', 'intermission', 'Stop applies a due transition first');
select is(scoring_test.act('resume_v1', 5, 1, 2000, '{}') #>> '{snapshot,phase}', 'finished', 'Resume catches up over every boundary');
reset role;
update game.lobbies set expires_at = clock_timestamp() + interval '1 hour' where id = clock_test.lobby(5);
select is(scoring_test.rpc('resume_v1', clock_test.guest(5, 3), pg_temp.input(jsonb_build_object('lobbyId', clock_test.lobby(5)))) #>> '{snapshot,phase}',
  'finished', 'Known results can be resumed');
select is(scoring_test.rpc('resume_v1', clock_test.guest(5, 3), pg_temp.input() - 'lobbyId') ->> 'code', 'NOT_MEMBER',
  'Results are not a current lobby');
update game.lobbies set expires_at = clock_timestamp() where id = clock_test.lobby(5);
select is(scoring_test.rpc('resume_v1', clock_test.guest(5, 3), pg_temp.input(jsonb_build_object('lobbyId', clock_test.lobby(5)))) ->> 'code',
  'NOT_MEMBER', 'Expired results are gone');

-- One request ID cannot name two lobbies, even for a member of both
insert into game.members(lobby_id, seat_id, guest_id, nickname, participating)
  values (clock_test.lobby(5), clock_test.seat(5, 9), clock_test.guest(7, 1), 'Also here', false);
update game.lobbies set expires_at = clock_timestamp() + interval '1 hour' where id = clock_test.lobby(5);
select is(scoring_test.rpc('stop_tracking_v1', clock_test.guest(7, 1), pg_temp.input(jsonb_build_object('lobbyId', clock_test.lobby(7)))) ->> 'ok',
  'true', 'First use of the ID');
select is(scoring_test.rpc('stop_tracking_v1', clock_test.guest(7, 1), pg_temp.input(jsonb_build_object('lobbyId', clock_test.lobby(5)))),
  '{"ok":false,"code":"REQUEST_CONFLICT"}', 'Reuse for another lobby');
select is((pg_temp.member(5, 9)).withdrawn_at, null, 'Changes nothing there');

-- Failures
create function pg_temp.break_reply() returns trigger language plpgsql as $$ begin raise 'secret detail'; end $$;
create trigger broken before update on game.members for each row execute function pg_temp.break_reply();
select throws_ok(format('select scoring_test.rpc(%L, %L, %L)', name, clock_test.guest(6, 1), pg_temp.input(jsonb_build_object('lobbyId', clock_test.lobby(6)))),
  'PT503', 'UNAVAILABLE', name || ' hides an unexpected failure') from unnest(array['resume_v1', 'stop_tracking_v1']) name;
create or replace function pg_temp.break_reply() returns trigger language plpgsql as $$
  begin raise query_canceled using message = 'secret detail'; end $$;
select throws_ok(format('select scoring_test.rpc(%L, %L, %L)', name, clock_test.guest(6, 1), pg_temp.input(jsonb_build_object('lobbyId', clock_test.lobby(6)))),
  'PT503', 'UNAVAILABLE', name || ' hides a timeout') from unnest(array['resume_v1', 'stop_tracking_v1']) name;
select * from finish();
rollback;
