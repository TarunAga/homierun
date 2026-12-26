begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
\ir fixtures.psql
select no_plan();

-- The job role
select ok(rolcanlogin and not (rolsuper or rolbypassrls or rolcreaterole or rolcreatedb or rolreplication or rolinherit),
  'The job role can sign in and has no special rights') from pg_roles where rolname = 'homierun_jobs';
select is_empty($$ select roleid::regrole from pg_auth_members where member = 'homierun_jobs'::regrole $$, 'It belongs to no other role');
select ok(setconfig @> array['search_path=""', 'lock_timeout=2s', 'statement_timeout=55s'], 'Its sessions are bounded')
  from pg_db_role_setting where setrole = 'homierun_jobs'::regrole;
select is_empty($$ select c.oid::regclass from pg_class c where c.relnamespace in ('game'::regnamespace, 'auth'::regnamespace, 'vault'::regnamespace)
  and c.relkind in ('r','v','m') and has_table_privilege('homierun_jobs', c.oid, 'select,insert,update,delete,truncate') $$, 'It reads and writes no table directly');
select is((select string_agg(proname, ' ' order by proname) from pg_proc where pronamespace in ('game'::regnamespace, 'api'::regnamespace)
  and has_function_privilege('homierun_jobs', oid, 'execute')),
  'delete_idle_guests each_lobby job_step purge_rows record_run report_health run_guests run_purge run_sweep', 'It runs only its own entry points');
select throws_ok(format('select retention_test.as_jobs(%L)', q), '42501', null, 'Jobs cannot run: ' || q) from unnest(array[
  'select id::text from game.lobbies', 'select id::text from auth.users', 'delete from auth.users',
  'select game.advance(gen_random_uuid(), now())', 'select game.cancel(gen_random_uuid(), now(), ''x'')',
  'select game.set_admission(false)', 'select game.cancel_match(gen_random_uuid())', 'select game.health()', 'update game.admission set max_live = 9',
  'select game.guest_is_idle(gen_random_uuid(), now())']) q;

-- Everything this packet adds stays away from guests and the service key.
create temporary table added on commit drop as select oid, proname, proowner::regrole::text as owner, prosecdef, prokind, proconfig from pg_proc
  where pronamespace = 'game'::regnamespace and proname = any (array['live_matches', 'check_admission', 'job_step', 'purge_rows', 'record_run',
    'health', 'report_health', 'set_admission', 'cancel_match', 'guest_is_idle', 'delete_idle_guests', 'each_lobby', 'run_sweep', 'run_purge', 'run_guests']);
select is(count(*), 15::bigint, 'Checked every new function') from added;
select is_empty($$ select proname, who from added, unnest(array['anon', 'authenticated', 'service_role']) who
  where has_function_privilege(who, oid, 'execute') $$, 'No API role can run any of them');
select is_empty($$ select t, who from unnest(array['game.admission', 'game.job_runs']) t, unnest(array['anon', 'authenticated', 'service_role']) who
  where has_table_privilege(who, t, 'select,insert,update,delete') $$, 'Nor read the switch or the job totals');
select is_empty($$ select who, call from unnest(array['anon', 'authenticated', 'service_role', 'homierun_engine', 'homierun_jobs']) who,
  unnest(array['game.cancel_match(uuid)', 'game.set_admission(boolean,integer)']) call where has_function_privilege(who, call, 'execute') $$,
  'Only an operator can cancel a match or change admission');
select ok(not has_table_privilege('homierun_engine', 'game.admission', 'insert,update,delete,truncate')
  and not has_function_privilege('homierun_engine', 'game.set_admission(boolean,integer)', 'execute'), 'The game engine cannot change admission');
select is_empty($$ select proname from added where prokind = 'f' and not coalesce(proconfig @> array['search_path=""'], false) $$, 'Functions pin an empty search path');
select is_empty($$ select proname from added where prokind = 'p' and prosecdef $$, 'Procedures run with the rights of the caller');
select is((select string_agg(proname, ' ' order by proname) from added where owner = 'postgres' and prosecdef), 'delete_idle_guests',
  'One function runs as postgres');
select is((select string_agg(who, ',') from unnest(array['anon', 'authenticated', 'service_role', 'homierun_jobs', 'homierun_engine']) who
  where has_function_privilege(who, 'game.delete_idle_guests(integer)', 'execute')), 'homierun_jobs', 'Only the jobs can call it');
select ok(not has_schema_privilege('homierun_engine', schema, 'create'), 'The engine cannot add functions to ' || schema)
  from unnest(array['game', 'api']) schema;

-- The schedule
select results_eq($$ select jobname, schedule, command, username::text, active from cron.job where jobname like 'homierun-%' order by 1 $$,
  $$ values ('homierun-guests', '17 * * * *', 'call game.run_guests()', 'homierun_jobs', true),
    ('homierun-health', '* * * * *', 'select game.report_health()', 'homierun_jobs', true),
    ('homierun-purge', '* * * * *', 'call game.run_purge()', 'homierun_jobs', true),
    ('homierun-sweep', '* * * * *', 'call game.run_sweep()', 'homierun_jobs', true) $$, 'Four jobs are scheduled under the job role');

-- Health. Set each fault just inside and just past its limit.
update game.job_runs set last_success_at = clock_timestamp(), duration_ms = 5, processed = 0, failed = 0;
create function pg_temp.alerts() returns text language sql volatile return (select string_agg(a, ' ' order by a)
  from jsonb_array_elements_text(game.health() -> 'alerts') a);
select is(pg_temp.alerts(), null, 'All quiet');
create function pg_temp.probe(p_change text) returns text language plpgsql as $$
begin
  execute p_change;
  raise exception using errcode = 'HR999', message = coalesce(pg_temp.alerts(), 'none');
exception when sqlstate 'HR999' then return sqlerrm;
end $$;
select clock_test.make_match(1, 3), clock_test.make_lobby(2, 3), clock_test.make_match(3, 3);
select retention_test.started(1, 40);
select retention_test.pass('advance', '{3}');
select game.cancel(clock_test.lobby(3), clock_timestamp(), 'PROBE');
select clock_test.add_evidence(1, 1);
update game.pair_evidence set expires_at = now() + interval '9 seconds';
update game.exit_evidence set expires_at = now() + interval '9 seconds';
insert into game.request_keys(guest_id, operation, request_id, command_digest, expires_at)
  select clock_test.guest(1, 1), 'stop_tracking_v1', gen_random_uuid(), '\x01', now() + interval '24 hours' from generate_series(1, 10000);
select is(pg_temp.probe(change), alerts, change) from (values
  ('select 1', 'none'),
  ('update game.job_runs set last_success_at = now() - interval ''140 seconds'' where job <> ''guests''', 'none'),
  ('update game.job_runs set last_success_at = now() - interval ''151 seconds'' where job = ''sweep''', 'SWEEP_LATE'),
  ('update game.job_runs set last_success_at = now() - interval ''151 seconds'' where job = ''purge''', 'PURGE_LATE'),
  ('update game.job_runs set last_success_at = now() - interval ''2 hours'' where job = ''guests''', 'none'),
  ('update game.job_runs set last_success_at = now() - interval ''131 minutes'' where job = ''guests''', 'GUESTS_LATE'),
  ('update game.job_runs set last_success_at = null, installed_at = now()', 'none'),
  ('update game.job_runs set last_success_at = null, installed_at = now() - interval ''3 hours''', 'GUESTS_LATE PURGE_LATE SWEEP_LATE'),
  ('update game.job_runs set failed = 1 where job = ''sweep''', 'SWEEP_FAILURES'),
  ('update game.job_runs set duration_ms = 30001 where job = ''purge''', 'PURGE_SLOW'),
  ('update game.matches set deadline = now() - interval ''110 seconds'' where phase = ''active''', 'none'),
  ('update game.matches set deadline = now() - interval ''121 seconds'' where phase = ''active''', 'MATCHES_OVERDUE'),
  ('update game.lobbies set expires_at = now() - interval ''110 seconds''', 'none'),
  ('update game.lobbies set expires_at = now() - interval ''121 seconds'' where status = ''waiting''', 'LOBBIES_OVERDUE'),
  ('update game.lobbies set expires_at = now() - interval ''121 seconds'' where status = ''cancelled''', 'RESULTS_NOT_DELETED'),
  ('update game.lobbies set expires_at = now() - interval ''121 seconds'' where status = ''playing''', 'none'),
  ('update game.latest_fixes set captured_at = now() - interval ''120 seconds''', 'none'),
  ('update game.latest_fixes set captured_at = now() - interval ''131 seconds'' where seat_id = ''' || clock_test.seat(1, 1) || '''', 'POSITIONS_NOT_DELETED'),
  ('update game.pair_evidence set expires_at = now() - interval ''121 seconds''', 'POSITIONS_NOT_DELETED'),
  ('update game.exit_evidence set expires_at = now() - interval ''121 seconds''', 'POSITIONS_NOT_DELETED'),
  ('insert into game.request_keys(guest_id, operation, request_id, command_digest, expires_at) values ('''
    || clock_test.guest(1, 1) || ''', ''stop_tracking_v1'', gen_random_uuid(), ''\x01'', now() + interval ''24 hours'')', 'REQUEST_KEYS_GROWING'),
  ('update game.request_keys set expires_at = now() - interval ''110 seconds''', 'none'),
  ('update game.request_keys set expires_at = now() - interval ''121 seconds''', 'PURGE_BACKLOG'),
  ('insert into game.seen_fixes values (''' || clock_test.lobby(1) || ''', ''' || clock_test.seat(1, 1)
    || ''', gen_random_uuid(), now() - interval ''121 seconds'')', 'PURGE_BACKLOG'),
  ('insert into game.rate_buckets values (''' || clock_test.guest(1, 1) || ''', ''probe'', now() - interval ''121 seconds'', 1)', 'PURGE_BACKLOG')
) v(change, alerts);

-- Aggregates only, with players, positions and roles in the tables.
create temporary table report on commit drop as select game.health() as h;
select ok(h::text !~ '[0-9a-f]{8}-[0-9a-f]{4}|Player|tagger|hider|caught|"lat"|coordinates', 'No name, ID, role or place in the report') from report;
select is(h -> 'admission', '{"open":true,"maxLive":100,"live":1}', 'It shows admission') from report;
select is((h -> 'requestKeysLastHour')::integer, 10000, 'It counts new retry receipts') from report;
select ok(h -> 'tables' ?& array['request_keys', 'seen_fixes', 'rate_buckets', 'revoked_invites', 'guest_activity', 'latest_fixes'], 'It sizes every table') from report;
select is(game.health() -> 'alerts', (select x -> 'alerts' from (select game.health() as x) y), 'Reading it changes nothing');
select lives_ok($$ select retention_test.as_jobs('select game.report_health()') $$, 'The alert job runs under its own role');
select * from finish();
rollback;
