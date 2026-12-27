begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select no_plan();
\ir support.psql

-- T01. Guest 1 leads lobby A with guest 2. Guest 3 was removed from it. Guest
-- 4 leads lobby B. Try every lobby operation on A from outside.
create temporary table a on commit drop as select pg_temp.lobby(1, 1, 2, 3) as id;
create temporary table b on commit drop as select pg_temp.lobby(2, 4, 5) as id;
create temporary table commands on commit drop as
  select action, 'manage_lobby_v1' as rpc, jsonb_build_object('requestId', gen_random_uuid(), 'lobbyId', a.id,
    'settingsVersion', 1, 'action', action) || patch as input from a cross join lateral (values
    ('replace_settings', jsonb_build_object('settings', pg_temp.settings())), ('rotate_invite', pg_temp.invite(3)),
    ('remove_member', jsonb_build_object('targetSeatId', pg_temp.seat(a.id, 2))),
    ('transfer_leader', jsonb_build_object('targetSeatId', pg_temp.seat(a.id, 2))), ('cancel', '{}'), ('leave', '{}')) t(action, patch)
  union all select 'ready', 'set_ready_v1', jsonb_build_object('requestId', gen_random_uuid(), 'lobbyId', a.id,
    'settingsVersion', 1, 'ready', true, 'fix', pg_temp.fix()) from a
  union all select 'not ready', 'set_ready_v1', jsonb_build_object('requestId', gen_random_uuid(), 'lobbyId', a.id,
    'settingsVersion', 1, 'ready', false) from a;
select is(pg_temp.manage(a.id, 1, 'remove_member', jsonb_build_object('targetSeatId', pg_temp.seat(a.id, 3))) ->> 'ok',
  'true', 'Remove guest 3') from a;
create temporary table before on commit drop as select pg_temp.lobby_state() as state;

select is(pg_temp.rpc(guest, rpc, input), '{"ok":false,"code":"NOT_MEMBER"}', who || ': ' || action) from commands
  cross join (values (4, 'Leader of another lobby'), (3, 'Removed member'), (6, 'Guest without a lobby')) t(guest, who);
select is(pg_temp.rpc(guest, 'join_lobby_v1', input), '{"ok":false,"code":"INVITE_UNAVAILABLE"}', who || ' cannot join with the revoked invite')
  from (values (3, 'Removed member'), (6, 'Guest without a lobby')) t(guest, who)
  cross join lateral (values (pg_temp.join_input('Holly', 1)), (pg_temp.join_by_code('Holly', 1))) i(input);
select is(pg_temp.rpc(6, 'manage_lobby_v1', input || jsonb_build_object('lobbyId', gen_random_uuid())),
  '{"ok":false,"code":"NOT_MEMBER"}', 'An unknown lobby looks the same: ' || action) from commands where rpc = 'manage_lobby_v1';
-- A seat from another lobby cannot be addressed through one's own.
select is(pg_temp.manage(b.id, 4, action, jsonb_build_object('targetSeatId', pg_temp.seat(a.id, 2))) ->> 'code', 'STALE_VERSION',
  'No ' || action || ' across lobbies') from a, b, unnest(array['remove_member', 'transfer_leader']) action;
select is(pg_temp.lobby_state(), state, 'No outside command changed anything') from before;

-- Logged-out callers do not reach the functions.
create temporary table entry on commit drop as select format('select api.%I(%L)', rpc, input) as call, action from commands
  union all select format('select api.create_lobby_v1(%L)', pg_temp.create_input('Ivy', 5)), 'create'
  union all select format('select api.join_lobby_v1(%L)', pg_temp.join_input('Ivy', 2)), 'join'
  union all select format('select api.preview_zones_v1(%L)', jsonb_build_object('requestId', gen_random_uuid(),
    'settings', pg_temp.settings())), 'preview';
grant select on entry to anon, authenticated;
do $$ begin perform set_config('request.jwt.claims', '', true); end $$;
set local role anon;
select throws_ok(call, '42501', null, 'Logged out: ' || action) from entry;
reset role;
set local role authenticated;
select throws_ok('select game.find_lobby()', '42501', null, 'No direct membership lookup');
select throws_ok('select game.manage_lobby_v1(''{}'')', '42501', null, 'No direct call to an implementation');
reset role;

-- Every private function belongs to the engine with a pinned search path.
select ok(p.proowner = 'homierun_engine'::regrole and p.proconfig @> array['search_path=""']
  and p.prosecdef = (p.proname ~ '_v1$') and has_function_privilege('authenticated', p.oid, 'execute') = (p.proname ~ '_v1$'),
  'Owner, search path and grants: ' || p.proname) from pg_proc p where p.pronamespace = 'game'::regnamespace
  and p.proname = any (array['failure', 'normalize_settings', 'zone_schedule', 'ready_to_start', 'find_lobby', 'run_command',
    'create_lobby', 'join_lobby', 'manage_lobby', 'set_ready', 'preview_zones', 'replay', 'local_outline', 'perimeter_margin', 'remember_invite',
    'create_lobby_v1', 'join_lobby_v1', 'manage_lobby_v1', 'preview_zones_v1', 'set_ready_v1']);
select ok(relrowsecurity and relforcerowsecurity and not has_table_privilege('authenticated', oid, 'select,insert,update,delete')
  and not has_table_privilege('anon', oid, 'select,insert,update,delete'), 'Revoked invites stay private')
  from pg_class where oid = 'game.revoked_invites'::regclass;
select ok(not has_schema_privilege('homierun_engine', schema, 'create'), 'The engine cannot add functions to ' || schema)
  from unnest(array['game', 'api']) schema;
select * from finish();
rollback;
