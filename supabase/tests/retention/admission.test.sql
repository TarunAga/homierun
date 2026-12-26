begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select no_plan();
select is(a::text, '(t,t,1)', 'The local seed opens admission for one match') from game.admission a;

-- Replay what the migration itself recorded, without the seed.
create function pg_temp.unseeded() returns text language plpgsql as $$
declare step text; answer text;
begin
  drop table game.admission;
  for step in select s from supabase_migrations.schema_migrations, unnest(statements) with ordinality x(s, n)
    where version = '20261226130000' and s ~ '(create table|insert into|update|delete from) game\.admission' and s !~ 'create function' order by n
  loop execute step; end loop;
  select string_agg(a::text, ' ') into answer from game.admission a;
  raise exception using errcode = 'HR999', message = answer;
exception when sqlstate 'HR999' then return sqlerrm;
end $$;
select is(pg_temp.unseeded(), '(t,f,1)', 'Migrations alone leave it closed');
\ir fixtures.psql
select is(a::text, '(t,1)', 'Set the limit back to one') from game.set_admission(p_max_live => 1) a;

select clock_test.make_lobby(k, 3, '{"roundSeconds":[30,45]}') from generate_series(1, 6) k;
create function pg_temp.go(k integer, p_request integer default 1, p_changes jsonb default '{}') returns jsonb
language sql return clock_test.start(clock_test.guest(k, 1), clock_test.command(k, p_request, p_changes));
create function pg_temp.full_up(p_reply jsonb, p_label text) returns text language sql
  return is(p_reply, '{"ok":false,"code":"CAPACITY_REACHED","retryAfterMs":10000}', p_label);
create function pg_temp.stored(k integer) returns text language sql volatile return (
  select concat_ws(E'\n', l, (select string_agg(m::text, E'\n' order by m.seat_id) from game.members m where m.lobby_id = l.id),
    (select count(*) from game.matches where lobby_id = l.id), (select count(*) from game.request_keys where guest_id = clock_test.guest(k, 1)),
    (select count(*) from game.revoked_invites where lobby_id = l.id))
  from game.lobbies l where l.id = clock_test.lobby(k));

select ok((pg_temp.go(1) ->> 'ok')::boolean, 'The first match starts');
create temporary table waiting on commit drop as select pg_temp.stored(2) as was;
select pg_temp.full_up(pg_temp.go(2), 'The second must wait');
select is(pg_temp.stored(2), was, 'Its lobby, invite, readiness and retry key are unchanged') from waiting;
update game.members set ready_fix_at = now() - interval '1 minute' where seat_id = clock_test.seat(2, 2);
select is(pg_temp.go(2) ->> 'code', 'NOT_READY', 'Readiness is reported before capacity');
select is(pg_temp.go(2, 1, '{"settingsVersion":2}') ->> 'code', 'STALE_VERSION', 'So is an old version');
update game.members set ready_fix_at = clock_timestamp() where seat_id = clock_test.seat(2, 2);
create temporary table running on commit drop as select id from game.matches where lobby_id = clock_test.lobby(1);
select ok((r ->> 'ok')::boolean and r #>> '{snapshot,matchId}' = id::text, 'A retried start still succeeds while full')
  from running, pg_temp.go(1) r;

-- Every live phase holds the slot. The final deadline frees it, swept or not.
create function pg_temp.at(p_seconds numeric) returns text language plpgsql as $$
begin
  perform retention_test.started(1, p_seconds);
  perform retention_test.pass('advance');
  return clock_test.phase(1);
end $$;
select is(pg_temp.at(31), 'active 1 00:01:00', 'Round one');
select pg_temp.full_up(pg_temp.go(2), 'Full during a round');
select is(pg_temp.at(61), 'intermission 1 00:01:30', 'Break');
select pg_temp.full_up(pg_temp.go(2), 'Full during a break');
select is(pg_temp.at(134), 'active 2 00:02:15', 'Last seconds');
select pg_temp.full_up(pg_temp.go(2), 'Full until the end');
select retention_test.started(1, 135);
select is(clock_test.phase(1), 'active 2 00:02:15', 'Over, but nobody has noticed');
select ok((pg_temp.go(2) ->> 'ok')::boolean, 'The request ID that was refused now starts the second match');
select is(retention_test.pass('advance'), '1', 'The first is finished later');

-- Two at once, then an early end.
select is(a::text, '(t,2)', 'Raise the limit and keep it open') from game.set_admission(null, 2) a;
select ok((pg_temp.go(3) ->> 'ok')::boolean, 'Room for one more');
select pg_temp.full_up(pg_temp.go(4), 'But not for two');
select game.cancel(clock_test.lobby(3), clock_timestamp(), 'PROBE');
select ok((pg_temp.go(4) ->> 'ok')::boolean, 'A cancelled match frees its slot');
select is(a::text, '(t,1)', 'Lower the limit below the number running') from game.set_admission(p_max_live => 1) a;
select pg_temp.full_up(pg_temp.go(5), 'Nothing starts until enough have ended');

-- Closing.
select is(a::text, '(f,1)', 'Close and keep the limit') from game.set_admission(false) a;
select is(a::text, '(f,1)', 'Changing the limit does not reopen') from game.set_admission(p_max_live => 1) a;
select game.cancel(clock_test.lobby(4), clock_timestamp(), 'PROBE');
select retention_test.started(2, 31);
select is(retention_test.pass('advance'), '2', 'A running match continues when admission closes');
select is(clock_test.phase(2), 'active 1 00:01:00', 'It reaches its next round');
select ok((pg_temp.go(2) ->> 'ok')::boolean, 'Its retried start still succeeds');
select game.cancel(clock_test.lobby(2), clock_timestamp(), 'PROBE');
select is(game.live_matches(), 0::bigint, 'Nothing is running');
select pg_temp.full_up(pg_temp.go(5), 'Closed looks the same as full');
select is(a::text, '(t,1)', 'Reopen') from game.set_admission(true) a;
select ok((pg_temp.go(5) ->> 'ok')::boolean, 'Starts work again');
select throws_ok(format('select game.set_admission(p_max_live => %s)', n), '23514', null, 'Refuse a limit of ' || n) from unnest(array[0, 101]) n;
select throws_ok('insert into game.admission(only_row) values (false)', '23514', null, 'Only one row');

-- A full lobby answers a join with the same code and nothing to wait for.
select clock_test.make_lobby(20, 20);
update game.lobbies set invite_digest = '\x07', code_digest = '\x08' where id = clock_test.lobby(20);
insert into auth.users(id, is_anonymous) values (clock_test.guest(60, 1), true);
select set_config('request.jwt.claims', jsonb_build_object('sub', clock_test.guest(60, 1), 'is_anonymous', true)::text, true);
update game.lobbies set invite_digest = game.invite_digest('inviteToken', md5('full')) where id = clock_test.lobby(20);
set local role authenticated;
select is(api.join_lobby_v1(jsonb_build_object('requestId', gen_random_uuid(), 'name', 'Late', 'inviteToken', md5('full'))),
  '{"ok":false,"code":"CAPACITY_REACHED"}', 'A full lobby adds no delay');
reset role;
select * from finish();
rollback;
