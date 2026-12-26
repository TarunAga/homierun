begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select no_plan();

-- The auth fixture and test-only role changes disappear on rollback.
insert into auth.users(id,is_anonymous) values
 ('00000000-0000-4000-8000-000000000001',true),
 ('00000000-0000-4000-8000-000000000002',true),
 ('00000000-0000-4000-8000-000000000003',true);
select has_schema('game','Private schema exists');
select has_schema('api','RPC schema exists');
select ok(not exists (
  select from pg_class where relnamespace = 'game'::regnamespace and relkind = 'r'
  and (not relrowsecurity or not relforcerowsecurity)
),'All game tables enforce RLS');
select ok(not exists (
  select from pg_class c cross join (values ('anon'),('authenticated')) as r(who)
  where relnamespace = 'game'::regnamespace and relkind in ('r','v')
  and has_table_privilege(who, c.oid, 'SELECT,INSERT,UPDATE,DELETE')
),'Neither guest role has raw data privileges');
-- An RPC grants its invoker wrapper and the bound definer implementation
-- together. Guests still have no game schema usage, checked below.
select ok(not exists (
  select from pg_proc p where p.pronamespace in ('game'::regnamespace,'api'::regnamespace)
  and has_function_privilege('anon',p.oid,'execute')
),'Logged-out callers cannot execute any function');
select ok(not exists (
  select from pg_proc p where p.pronamespace = 'game'::regnamespace
  and has_function_privilege('authenticated',p.oid,'execute')
  and not (p.prosecdef and p.proowner = 'homierun_engine'::regrole and p.proname ~ '_v[0-9]+$'
    and exists (select from pg_proc w where w.pronamespace = 'api'::regnamespace
      and w.proname = p.proname and w.proargtypes = p.proargtypes and not w.prosecdef
      and has_function_privilege('authenticated',w.oid,'execute')))
),'Guests can execute only definer implementations bound to an api wrapper');
select ok(not has_schema_privilege('authenticated','game','usage')
  and not has_schema_privilege('anon','game','usage'),'Guest roles cannot name private functions');
select ok(not has_schema_privilege('anon','api','usage') and
  has_schema_privilege('authenticated','api','usage'),'Only signed-in guests get API usage');
select ok(not exists (select from pg_publication_tables where schemaname='game'
  and pubname='supabase_realtime'),'Game tables excluded from Realtime');

set local role anon;
select throws_ok('select * from game.lobbies','42501',null,'Anonymous callers cannot inspect lobbies');
reset role;
set local role authenticated;
select throws_ok('select * from game.assignments','42501',null,'Signed-in users cannot read roles');
select throws_ok('select game.require_guest()','42501',null,'No direct helper calls');
select throws_ok($$select game.command_digest('{}')$$,'42501',null,'No access to command signing');
reset role;

set local role homierun_engine;
select throws_ok('select game.require_guest()','42501','FORBIDDEN','Engine requires verified subject');
do $$ begin
  perform set_config('request.jwt.claims','{"sub":"00000000-0000-4000-8000-000000000001","is_anonymous":true}',true);
end $$;
select is(game.lock_guest(),'00000000-0000-4000-8000-000000000001'::uuid,'Use verified guest subject');
insert into game.lobbies(id,leader_seat_id,settings) values
 ('10000000-0000-4000-8000-000000000001','20000000-0000-4000-8000-000000000001','{}');
insert into game.members(lobby_id,seat_id,guest_id,nickname)
 values ('10000000-0000-4000-8000-000000000001','20000000-0000-4000-8000-000000000001',game.actor(),'One');
select ok(is_leader and locked_at <= clock_timestamp(),'Member lock returns current leader and DB time')
  from game.lock_member('10000000-0000-4000-8000-000000000001');
select throws_ok('update game.assignments set role = role','42501',null,'Engine cannot update assignments');
select is((select count(*) from generate_series(1,6)
  where game.throttle('create_lobby_v1') = 0),5::bigint,'One over quota returns a retry delay');
select is(game.throttle('stop_tracking_v1'),0,'Stop sharing stays available');
create temporary table receipt on commit drop as
  select * from game.claim_request('start_match_v1','30000000-0000-4000-8000-000000000001','{"a":1,"b":2}');
select is((select decision from receipt),'new','First valid command can mutate');
select ok(r.decision = 'replay' and r.receipt_id = s.receipt_id,'Retry returns the original reference')
  from game.claim_request('start_match_v1','30000000-0000-4000-8000-000000000001','{"b":2,"a":1}') r
  cross join receipt s;
select is((select decision from game.claim_request('start_match_v1','30000000-0000-4000-8000-000000000001','{"a":2}')),
  'REQUEST_CONFLICT','Reject changed payload on a reused key');

do $$ begin
  perform set_config('request.jwt.claims','{"sub":"00000000-0000-4000-8000-000000000002","is_anonymous":true}',true);
end $$;
select is_empty($$select * from game.lock_member('10000000-0000-4000-8000-000000000001')$$,
 'No lobby or leader information for a different guest');
select is(game.throttle('create_lobby_v1'),0,'Rate bucket is per guest');
select is((select decision from game.claim_request('start_match_v1','30000000-0000-4000-8000-000000000001','{"a":2}')),
  'new','Distinct guests do not share command keys');
select throws_ok($$insert into game.members(lobby_id,guest_id,nickname)
  values ('10000000-0000-4000-8000-000000000001',game.actor(),'oNe')$$,
  '23505',null,'Reject case-insensitive duplicate names');
insert into game.members(lobby_id,guest_id,nickname)
 values ('10000000-0000-4000-8000-000000000001',game.actor(),'Two');
delete from game.members where guest_id=game.actor();
select is_empty($$select * from game.lock_member('10000000-0000-4000-8000-000000000001')$$,
 'Membership is revoked immediately on removal');
reset role;
delete from auth.users where id='00000000-0000-4000-8000-000000000002';
set local role homierun_engine;
select throws_ok('select game.require_guest()','42501','FORBIDDEN','Stale JWT cannot reclaim deleted guest');
reset role;
set constraints all immediate;

-- Example W05+ creation pattern. The API role can execute one wrapper and
-- its bound implementation but cannot resolve private objects by name.
grant create on schema game, api to homierun_engine;
set local role homierun_engine;
create function game.w01_probe() returns uuid language sql security definer
  set search_path = '' return game.require_guest();
create function api.w01_probe() returns uuid language sql security invoker
  set search_path = '' return game.w01_probe();
reset role;
revoke create on schema game, api from homierun_engine;
select ok(not has_function_privilege('authenticated','api.w01_probe()','execute')
  and not has_function_privilege('anon','api.w01_probe()','execute'),'No implicit wrapper execution');
grant execute on function game.w01_probe(), api.w01_probe() to authenticated;
set local role anon;
select throws_ok('select api.w01_probe()','42501',null,'Unsigned API call denied');
reset role;
set local role authenticated;
do $$ begin
  perform set_config('request.jwt.claims','{"sub":"00000000-0000-4000-8000-000000000001","is_anonymous":true}',true);
end $$;
select is(api.w01_probe(),'00000000-0000-4000-8000-000000000001'::uuid,'Explicit wrapper grants work');
select throws_ok('select game.w01_probe()','42501',null,'Private functions still cannot be named');
reset role;
select * from finish();
rollback;
