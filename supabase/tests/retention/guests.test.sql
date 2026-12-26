begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
\ir fixtures.psql
select no_plan();

-- Ages in hours. Null means the row or time does not exist.
create temporary table person(n integer, label text, created numeric, signed_in numeric, seen numeric, refreshed numeric,
  anonymous boolean, stays boolean) on commit drop;
insert into person values
  (1, 'signed up 24 h ago and never came back', 24.01, null, null, null, true, false),
  (2, 'signed up just under 24 h ago', 23.99, null, null, null, true, true),
  (3, 'last request 24 h ago', 200, 200, 24.01, 200, true, false),
  (4, 'last request just under 24 h ago', 200, 200, 23.99, 200, true, true),
  (5, 'awaiting a seat on a page that refreshed its session', 200, 200, null, 23.99, true, true),
  (6, 'refreshed the session 24 h ago', 200, 200, null, 24.01, true, false),
  (7, 'signed in again recently', 200, 23.99, null, null, true, true),
  (8, 'permanent account, idle for weeks', 900, 900, 900, 900, false, true),
  (9, 'permanent account that never played', 900, null, null, null, false, true),
  (10, 'idle, with a seat in a lobby', 200, 200, 48, 200, true, true),
  (11, 'idle, with results still kept', 200, 200, 48, 200, true, true),
  (12, 'idle, whose deletion fails', 200, 200, 48, 200, true, true);
create function pg_temp.id(n integer) returns uuid language sql immutable return clock_test.guest(50, n);
create function pg_temp.ago(hours numeric) returns timestamptz language sql volatile return clock_timestamp() - hours * interval '1 hour';
insert into auth.users(id, is_anonymous, created_at, last_sign_in_at)
  select pg_temp.id(n), anonymous, pg_temp.ago(created), pg_temp.ago(signed_in) from person;
insert into auth.sessions(id, user_id, created_at, updated_at)
  select gen_random_uuid(), pg_temp.id(n), pg_temp.ago(created), pg_temp.ago(refreshed) from person where refreshed is not null;
insert into game.guest_activity select pg_temp.id(n), pg_temp.ago(seen) from person where seen is not null;
insert into game.request_keys(guest_id, operation, request_id, command_digest, expires_at)
  values (pg_temp.id(3), 'stop_tracking_v1', gen_random_uuid(), '\x01', now() + interval '1 hour');
insert into game.rate_buckets values (pg_temp.id(3), 'sync_v1', now() + interval '1 hour', 1);
select clock_test.make_lobby(1, 3), clock_test.make_lobby(2, 3);
update game.members set guest_id = pg_temp.id(10) where seat_id = clock_test.seat(1, 3);
update game.members set guest_id = pg_temp.id(11) where seat_id = clock_test.seat(2, 3);
select game.cancel(clock_test.lobby(2), clock_timestamp(), 'PROBE');
create function pg_temp.refuse() returns trigger language plpgsql as $$ begin raise exception 'synthetic failure'; end $$;
create trigger refuse before delete on auth.users for each row
  when (old.id = '00000000-0000-4000-8000-000000005012') execute function pg_temp.refuse();

-- Auth belongs to the provider, which alters its tables on its own schedule.
select is_empty($$ select objid::regprocedure, refobjid::regclass, refobjsubid from pg_depend d join pg_proc p on p.oid = d.objid
  join pg_class c on c.oid = d.refobjid where d.classid = 'pg_proc'::regclass and d.refclassid = 'pg_class'::regclass
  and p.pronamespace in ('game'::regnamespace, 'api'::regnamespace) and c.relnamespace = 'auth'::regnamespace $$,
  'No function ties down a column that Auth owns');
select is(retention_test.as_jobs('select removed from game.delete_idle_guests(1)'), '1', 'A batch is bounded');
select is(retention_test.as_jobs('select format(''%s %s'', removed, failed) from game.delete_idle_guests(100)'), '2 1', 'A failure does not stop the rest');
select is(exists (select from auth.users where id = pg_temp.id(n)), stays, case when stays then 'Keep: ' else 'Delete: ' end || label) from person;
select is(retention_test.as_jobs('select removed from game.delete_idle_guests(100)'), '0', 'Repeating it removes nobody else');
select ok(not exists (select from game.guest_activity where guest_id = pg_temp.id(3))
  and not exists (select from auth.sessions where user_id = pg_temp.id(3))
  and not exists (select from game.request_keys where guest_id = pg_temp.id(3))
  and not exists (select from game.rate_buckets where guest_id = pg_temp.id(3)), 'Sessions, receipts and throttles go with the account');
select is((select count(*) from game.members), 6::bigint, 'No seat was touched');

-- An unexpired token of a deleted account opens nothing and restores nothing.
create function pg_temp.call(p_name text, p_input jsonb) returns text language plpgsql as $$
declare reply jsonb;
begin
  perform set_config('request.jwt.claims', jsonb_build_object('sub', pg_temp.id(3), 'is_anonymous', true)::text, true);
  perform set_config('role', 'authenticated', true);
  execute format('select api.%I($1)', p_name) into reply using p_input || jsonb_build_object('requestId', gen_random_uuid());
  perform set_config('role', 'none', true);
  return reply ->> 'code';
end $$;
select is(pg_temp.call(name, input), 'FORBIDDEN', 'Deleted account: ' || name) from (values
  ('resume_v1', '{}'::jsonb),
  ('stop_tracking_v1', jsonb_build_object('lobbyId', clock_test.lobby(1))),
  ('sync_v1', jsonb_build_object('lobbyId', clock_test.lobby(1), 'knownRevision', null, 'roundIndex', null)),
  ('start_match_v1', jsonb_build_object('lobbyId', clock_test.lobby(1), 'settingsVersion', 1, 'expectedRevision', 10)),
  ('join_lobby_v1', jsonb_build_object('name', 'Ghost', 'inviteToken', md5('x'))),
  ('create_lobby_v1', jsonb_build_object('name', 'Ghost', 'inviteToken', md5('x'), 'joinCode', 'TESTAAAA', 'settings', clock_test.settings())),
  ('preview_zones_v1', jsonb_build_object('settings', clock_test.settings()))) v(name, input);
select ok(not exists (select from game.guest_activity where guest_id = pg_temp.id(3)), 'The account did not come back');

-- Once the results are deleted, nothing holds that guest any more.
update game.lobbies set expires_at = clock_timestamp() - interval '1 second' where id = clock_test.lobby(2);
select is(retention_test.pass('delete'), '2', 'Results expire');
select is(retention_test.as_jobs('select removed from game.delete_idle_guests(100)'), '1', 'Their idle guest follows');
select ok(not exists (select from auth.users where id = pg_temp.id(11)) and exists (select from auth.users where id = clock_test.guest(2, 1)),
  'A recent player of the same match stays');
set constraints all immediate;
select * from finish();
rollback;
