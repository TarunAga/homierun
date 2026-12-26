begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select no_plan();
\ir support.psql

create temporary table replies(label text primary key, input jsonb, reply jsonb) on commit drop;

-- Access. Neither the wrappers nor private helpers answer a logged-out caller.
select ok(not has_function_privilege('anon', p.oid, 'execute')
  and has_function_privilege('authenticated', p.oid, 'execute') and not p.prosecdef,
  'Only signed-in guests may call ' || p.proname) from pg_proc p
  where pronamespace = 'api'::regnamespace and proname in ('create_lobby_v1', 'join_lobby_v1', 'preview_zones_v1');
select ok(not has_function_privilege('authenticated', signature, 'execute'), 'Private: ' || signature)
  from unnest(array['game.normalize_settings(jsonb)', 'game.zone_schedule(jsonb)', 'game.failure(text,integer)',
    'game.run_command(text,jsonb)', 'game.replay(text,jsonb)']) signature;
do $$ begin perform set_config('request.jwt.claims',
  '{"sub":"00000000-0000-4000-8000-000000000001","is_anonymous":false}', true); end $$;
set local role authenticated;
select is(api.create_lobby_v1('{}') ->> 'code', 'FORBIDDEN', 'Reject a permanent account');
do $$ begin perform set_config('request.jwt.claims', '', true); end $$;
select is(api.join_lobby_v1('{}') ->> 'code', 'FORBIDDEN', 'Reject a missing identity');
do $$ begin perform set_config('request.jwt.claims',
  '{"sub":"00000000-0000-4000-8000-999999999999","is_anonymous":true}', true); end $$;
select is(api.join_lobby_v1('{"requestId":"f317ee76-d511-44e0-9cd8-3bb1bf3d8930","name":"Ghost","joinCode":"ABCD2345"}'),
  '{"ok":false,"code":"FORBIDDEN"}', 'Reject a deleted account with a live token');
reset role;

-- Shapes. A malformed command changes nothing.
create temporary table before on commit drop as select pg_temp.lobby_state() as state;
select is(pg_temp.rpc(1, 'create_lobby_v1', pg_temp.create_input('Aster', 1) || patch::jsonb),
  '{"ok":false,"code":"INVALID_INPUT"}', 'Create rejects ' || patch) from unnest(array[
  '{"actor":1}', '{"role":"tagger"}', '{"serverNow":null}', '{"requestId":"1"}', '{"name":" "}', '{"name":null}',
  '{"inviteToken":"ABABABABABABABABABABABABABABABAB"}', '{"joinCode":"ABCD01IO"}', '{"joinCode":"abcd2345"}',
  '{"settings":null}', '{"settings":{}}']) patch;
select is(pg_temp.rpc(1, 'create_lobby_v1', pg_temp.create_input('Aster', 1) - field) ->> 'code', 'INVALID_INPUT',
  'Create requires ' || field) from unnest(array['requestId', 'name', 'settings', 'inviteToken', 'joinCode']) field;
select is(pg_temp.rpc(1, 'create_lobby_v1', value) ->> 'code', 'INVALID_INPUT', 'Create rejects a non-object')
  from unnest(array[null, 'null', '[]', '"x"']::jsonb[]) value;
select is(pg_temp.rpc(1, 'join_lobby_v1', input) ->> 'code', 'INVALID_INPUT', 'Join rejects ' || label) from (values
  (pg_temp.join_input('Birch', 1) || pg_temp.invite(1), 'both credentials'),
  (pg_temp.join_input('Birch', 1) - 'inviteToken', 'no credential'),
  (pg_temp.join_input('Birch', 1) || '{"seatId":1}', 'an unknown key'),
  (pg_temp.join_input('Birch', 1) || '{"inviteToken":"ab"}', 'a short token'),
  (pg_temp.join_input('Birch', 1) - 'name', 'no name')) t(input, label);
select is(pg_temp.rpc(1, 'create_lobby_v1', pg_temp.create_input('Aster', 1, jsonb_build_object('settings',
  pg_temp.settings('{"parkOutline":{"type":"Polygon","coordinates":[[[1,1],[1,1.01],[1.01,1.01],[1,1]]]}}')))),
  '{"ok":false,"code":"INVALID_INPUT"}', 'Well-formed settings with an unusable outline');
select is(pg_temp.lobby_state(), state, 'Rejected commands leave no state or retry key') from before;

-- Previews
insert into replies select 'preview', null, pg_temp.rpc(1, 'preview_zones_v1',
  jsonb_build_object('requestId', gen_random_uuid(), 'settings', pg_temp.settings('{"roundSeconds":[30,45]}')));
select is(reply - 'serverNow', '{"ok":true,"deadline":null,"revision":null,"tracking":null,"snapshot":null,"preview":{
  "rounds":[{"zone":{"radiusM":200,"boundary":null},"minBreakSeconds":30,"breakSeconds":30},
            {"zone":{"radiusM":170,"boundary":null},"minBreakSeconds":0,"breakSeconds":0}],"totalSeconds":135}}',
  'Preview the documented custom schedule') from replies where label = 'preview';
select matches(reply ->> 'serverNow', '^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$', 'Millisecond UTC time')
  from replies where label = 'preview';
select ok(boundary ->> 'type' = 'Polygon' and boundary - 'type' - 'coordinates' = '{}'
  and jsonb_array_length(boundary -> 'coordinates') = 1
  and boundary #> '{coordinates,0,0}' = boundary #> '{coordinates,0,-1}', 'Preview a clipped park as one closed ring')
  from (select pg_temp.rpc(1, 'preview_zones_v1', jsonb_build_object('requestId', gen_random_uuid(), 'settings',
    pg_temp.settings('{"parkOutline":{"type":"Polygon","coordinates":[[[-0.0015,-0.0015],[0.0015,-0.0015],[0.0015,0.0015],[-0.0015,0.0015],[-0.0015,-0.0015]]]}}')))
    #> '{preview,rounds,0,zone,boundary}' as boundary) p;
select is(pg_temp.rpc(1, 'preview_zones_v1', jsonb_build_object('requestId', gen_random_uuid(), 'settings', pg_temp.settings(patch::jsonb))),
  '{"ok":false,"code":"INVALID_INPUT"}', 'Preview rejects ' || label) from (values
  ('{"parkOutline":{"type":"Polygon","coordinates":[[[-1,-1],[1,1],[1,-1],[-1,1],[-1,-1]]]}}', 'a well-formed outline that crosses itself'),
  ('{"startRadiusM":3001}', '3,001 m'), ('{"breakSeconds":[29,null,null,null]}', 'a short break')) t(patch, label);
select is(pg_temp.lobby_state(), state, 'Previews are not stored') from before;

-- Create
insert into replies select 'created', input, pg_temp.rpc(1, 'create_lobby_v1', input)
  from (select pg_temp.create_input('  Aster ', 1) as input) i;
select ok((reply ->> 'ok')::boolean and reply #>> '{snapshot,phase}' = 'waiting'
  and reply #>> '{snapshot,selfSeatId}' = reply #>> '{snapshot,leaderSeatId}'
  and reply #>> '{snapshot,roster,0,name}' = 'Aster', 'The creator leads a waiting lobby')
  from replies where label = 'created';
select is(reply #> '{snapshot,settings,breakSeconds}', '[null,null,null,null]', 'Store canonical settings')
  from replies where label = 'created';
create temporary table lobby on commit drop as
  select (reply #>> '{snapshot,lobbyId}')::uuid as id from replies where label = 'created';
select ok(row_to_json(l)::text !~ (input ->> 'inviteToken') and row_to_json(l)::text !~ (input ->> 'joinCode')
  and octet_length(invite_digest) = 32 and octet_length(code_digest) = 32 and invite_digest <> code_digest,
  'Store keyed digests only') from game.lobbies l, replies where label = 'created';
select ok(reply::text !~ (input ->> 'inviteToken') and reply::text !~ (input ->> 'joinCode')
  and reply::text !~ pg_temp.guest(1)::text, 'No invite or guest subject in the reply') from replies where label = 'created';
select ok(expires_at between clock_timestamp() + interval '29 minutes' and clock_timestamp() + interval '30 minutes',
  'Expire without activity') from game.lobbies;

update game.lobbies set revision = revision + 5;
select ok(r.reply #>> '{snapshot,lobbyId}' = replies.reply #>> '{snapshot,lobbyId}'
  and (r.reply ->> 'revision')::bigint = (replies.reply ->> 'revision')::bigint + 5, 'A retry returns current state')
  from replies cross join lateral (select pg_temp.rpc(1, 'create_lobby_v1', input) as reply) r where label = 'created';
select is(pg_temp.rpc(1, 'create_lobby_v1', input || '{"name":"Other"}'), '{"ok":false,"code":"REQUEST_CONFLICT"}',
  'Reject a reused request with another payload') from replies where label = 'created';
select is((select count(*) from game.lobbies), 1::bigint, 'One lobby after retries');
select is(pg_temp.rpc(1, 'create_lobby_v1', pg_temp.create_input('Aster', 2)) ->> 'code', 'FORBIDDEN',
  'One unfinished lobby per guest');

-- Collisions look the same whichever value was taken, and can be retried.
create temporary table collision on commit drop as select pg_temp.create_input('Birch', 2) as input;
select is(pg_temp.rpc(2, 'create_lobby_v1', input || patch), '{"ok":false,"code":"INVITE_UNAVAILABLE"}', 'Collision on ' || label)
  from collision cross join lateral (values (pg_temp.invite(1) - 'joinCode', 'the token'),
    (pg_temp.invite(1) - 'inviteToken', 'the code'), (pg_temp.invite(1), 'both')) t(patch, label);
select is_empty('select * from game.request_keys where guest_id = pg_temp.guest(2)', 'A collision keeps no claim');
select ok((pg_temp.rpc(2, 'create_lobby_v1', input) ->> 'ok')::boolean, 'The same request works with new values') from collision;

-- Join
insert into replies select 'joined', input, pg_temp.rpc(3, 'join_lobby_v1', input)
  from (select pg_temp.join_input('Cedar', 1) as input) i;
select ok((reply ->> 'ok')::boolean and jsonb_array_length(reply #> '{snapshot,roster}') = 2, 'Join by token')
  from replies where label = 'joined';
select is(rejoined #>> '{snapshot,selfSeatId}', reply #>> '{snapshot,selfSeatId}', 'Re-entry by code resumes the same seat')
  from replies cross join lateral (select pg_temp.rpc(3, 'join_lobby_v1', pg_temp.join_by_code('Renamed', 1)) as rejoined) r
  where label = 'joined';
select is((select array_agg(nickname order by nickname) from game.members where lobby_id = lobby.id), array['Aster', 'Cedar'],
  'Re-entry adds no member and keeps the name') from lobby;
select is(l.revision, (reply ->> 'revision')::bigint, 'Re-entry is not a public change')
  from replies, game.lobbies l join lobby using (id) where label = 'joined';
select is(pg_temp.rpc(4, 'join_lobby_v1', pg_temp.join_input('CEDAR', 1)), '{"ok":false,"code":"NAME_TAKEN"}',
  'Names differ by more than case');
select ok((pg_temp.rpc(4, 'join_lobby_v1', pg_temp.join_by_code('Dogwood', 1)) ->> 'ok')::boolean, 'Join by code');
select is(pg_temp.rpc(4, 'join_lobby_v1', pg_temp.join_input('Dogwood', 2)) ->> 'code', 'FORBIDDEN',
  'Leave the current lobby before joining another');

-- Seat 20
select ok(bool_and((pg_temp.rpc(i, 'join_lobby_v1', pg_temp.join_input('Guest ' || i, 1)) ->> 'ok')::boolean),
  'Fill 20 seats') from generate_series(5, 21) i;
select is(pg_temp.rpc(22, 'join_lobby_v1', pg_temp.join_input('Late', 1)), '{"ok":false,"code":"CAPACITY_REACHED"}', 'No seat 21');
select ok((pg_temp.rpc(21, 'join_lobby_v1', pg_temp.join_input('Again', 1)) ->> 'ok')::boolean, 'A full lobby lets its members back in');
select is((select count(*) from game.members where lobby_id = id), 20::bigint, 'Exactly 20 seats') from lobby;

-- The invite was valid when it was looked up, then rotated before the lock.
update game.lobbies set invite_digest = '\x01', code_digest = '\x02' from lobby where lobbies.id = lobby.id;
do $$ begin perform set_config('request.jwt.claims', jsonb_build_object('sub', pg_temp.guest(23), 'is_anonymous', true)::text, true); end $$;
select throws_ok(format('select game.join_lobby(%L, %L, clock_timestamp())', input, id), 'HR001', 'INVITE_UNAVAILABLE',
  'Check the ' || label || ' again under the lock') from lobby cross join (values
  (pg_temp.join_input('Elm', 1), 'token'), (pg_temp.join_by_code('Elm', 1), 'code')) t(input, label);

-- Unknown, expired and closed invites are indistinguishable.
update game.lobbies set expires_at = clock_timestamp() - interval '1 second' where leader_seat_id =
  (select seat_id from game.members where guest_id = pg_temp.guest(2));
select is(pg_temp.rpc(23, 'join_lobby_v1', input), '{"ok":false,"code":"INVITE_UNAVAILABLE"}', label || ' invite') from (values
  (pg_temp.join_input('Elm', 99), 'Unknown token'), (pg_temp.join_by_code('Elm', 99), 'Unknown code'),
  (pg_temp.join_input('Elm', 2), 'Expired token'), (pg_temp.join_by_code('Elm', 2), 'Expired code')) t(input, label);
select is(pg_temp.rpc(2, 'join_lobby_v1', pg_temp.join_input('Birch', 99)) ->> 'code', 'INVITE_UNAVAILABLE',
  'An expired lobby closes on its member''s next request');
select ok(l.status = 'cancelled' and l.settings is null and l.invite_digest is null and not m.participating,
  'Closing survives the rejected command') from game.members m join game.lobbies l on l.id = m.lobby_id
  where guest_id = pg_temp.guest(2);
select ok((pg_temp.rpc(2, 'create_lobby_v1', pg_temp.create_input('Birch', 3)) ->> 'ok')::boolean, 'Its member can start again');

-- Throttling precedes lookups. Sync-free limits from the plan.
delete from game.rate_buckets;
select results_eq($$select pg_temp.rpc(24, 'join_lobby_v1', pg_temp.join_input('Fir', 99), true) ->> 'code'
  from generate_series(1, 11)$$, $$select case when i <= 10 then 'INVITE_UNAVAILABLE' else 'RATE_LIMITED' end
  from generate_series(1, 11) i$$, 'Ten join attempts a minute');
select ok((pg_temp.rpc(24, 'join_lobby_v1', pg_temp.join_input('Fir', 1), true) ->> 'retryAfterMs')::integer between 1 and 60000,
  'Report when to retry');

-- Unexpected failures are generic. WHEN OTHERS alone would miss a timeout.
create function pg_temp.fail() returns trigger language plpgsql as $$
begin
  raise exception using errcode = current_setting('test.errcode'), message = 'secret ' || new.nickname, detail = 'more', hint = 'secret';
end $$;
create trigger broken before insert on game.members for each row execute function pg_temp.fail();
create function pg_temp.failure(p_errcode text) returns text language plpgsql as $$
declare message text; detail text; hint text; state text;
begin
  perform set_config('test.errcode', p_errcode, true);
  return pg_temp.rpc(25, 'create_lobby_v1', pg_temp.create_input('Gum', 4));
exception when query_canceled or others then
  get stacked diagnostics message = message_text, detail = pg_exception_detail, hint = pg_exception_hint, state = returned_sqlstate;
  return concat_ws('|', state, message, detail, hint);
end $$;
select is(pg_temp.failure(errcode), 'PT503|UNAVAILABLE||', 'Sanitize ' || label) from (values
  ('P0001', 'database exceptions'), ('57014', 'a statement timeout'), ('42501', 'a missing privilege')) t(errcode, label);
set constraints all immediate;
select * from finish();
rollback;
