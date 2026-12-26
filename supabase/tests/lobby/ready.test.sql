begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select no_plan();
\ir support.psql

create temporary table a on commit drop as select pg_temp.lobby(1, 1, 2, 3) as id;
create function pg_temp.a() returns uuid language sql as $$ select id from a $$;
create function pg_temp.code(p_reply jsonb) returns text language sql as $$ select coalesce(p_reply ->> 'code', 'OK') $$;
create function pg_temp.member(p_guest integer) returns game.members language sql as
  $$ select m from game.members m where lobby_id = pg_temp.a() and guest_id = pg_temp.guest(p_guest) $$;
create function pg_temp.starts() returns boolean language sql as
  $$ select game.ready_to_start(pg_temp.a(), clock_timestamp()) $$;
create temporary table before on commit drop as select pg_temp.lobby_state() as state;

-- Shapes and unusable readings leave no trace.
select is(pg_temp.code(pg_temp.ready(pg_temp.a(), 2, fix, patch::jsonb)), 'INVALID_INPUT', 'Reject ' || label) from (values
  (pg_temp.fix(), '{"ready":false}', 'a fix with ready false'), (null, '{"ready":true}', 'ready without a fix'),
  (pg_temp.fix(), '{"ready":"true"}', 'a string flag'), (pg_temp.fix(), '{"actor":1}', 'an unknown key'),
  (pg_temp.fix() - 'lat', '{}', 'an incomplete fix'), (pg_temp.fix('{"lat":91}'), '{}', 'an impossible latitude'),
  (pg_temp.fix('{"accuracyM":0}'), '{}', 'zero accuracy'), (pg_temp.fix('{"role":1}'), '{}', 'an unknown fix key')) t(fix, patch, label);
select is(pg_temp.code(pg_temp.ready(pg_temp.a(), 2, fix)), 'NOT_READY', 'Not ready with ' || label) from (values
  (pg_temp.fix('{}', '11 seconds'), 'an 11 s old reading'), (pg_temp.fix('{}', '-4 seconds'), 'a reading from the future'),
  (pg_temp.fix('{"accuracyM":12.6}'), 'accuracy above half the catch distance'),
  (pg_temp.fix('{"lng":0.00175}'), 'a circle of uncertainty across the edge'),
  (pg_temp.fix('{"lat":1}'), 'a position outside')) t(fix, label);
-- Exact limits against a fixed clock. A 40 m catch would allow 20 m by itself.
create temporary table limits on commit drop as select '2026-12-26T10:00:00Z'::timestamptz as at,
  game.normalize_settings(pg_temp.settings('{"catchM":40}')) as settings;
select is(game.preflight_passes(settings, jsonb_build_object('lat', 0, 'lng', 0, 'accuracyM', accuracy, 'capturedAt', at - age), at),
  wanted, label) from limits cross join (values
  (15, interval '1 second', true, 'Accept 15 m accuracy'), (15.1, '1 second', false, 'Cap accuracy at 15 m'),
  (6, '10 seconds', true, 'Accept a reading exactly 10 s old'), (6, '10.001 seconds', false, 'Refuse one a millisecond older'),
  (6, '-2 seconds', true, 'Accept a reading exactly 2 s ahead'), (6, '-2.001 seconds', false, 'Refuse one a millisecond further ahead'))
  t(accuracy, age, wanted, label);
select is(pg_temp.code(pg_temp.ready(pg_temp.a(), 2, pg_temp.fix(), '{"settingsVersion":2}')), 'STALE_VERSION', 'Ready for these settings only');
select is(pg_temp.code(pg_temp.ready(pg_temp.a(), 9, pg_temp.fix())), 'NOT_MEMBER', 'Members only');
select is(pg_temp.lobby_state(), state, 'Rejected preflights change nothing') from before;

-- Ready
create temporary table first on commit drop as select pg_temp.fix('{"accuracyM":12.5,"lat":0.00000321}', '5 seconds') as fix,
  jsonb_build_object('requestId', gen_random_uuid()) as patch, clock_timestamp() as at, 0::bigint as revision;
update first set revision = (select revision from game.lobbies where id = pg_temp.a());
select is(pg_temp.code(pg_temp.ready(pg_temp.a(), 2, fix, patch)), 'OK', 'Accept a good reading') from first;
select ok((m).ready_version = 1 and (m).ready_fix_at >= at and (m).ready_fix_at <= clock_timestamp(),
  'Store the version and receipt time') from first, pg_temp.member(2) m;
select is(l.revision, first.revision + 1, 'Becoming ready is public') from first, game.lobbies l where l.id = pg_temp.a();
select ok(position('0.00000321' in concat((select jsonb_agg(m) from game.members m), (select jsonb_agg(l) from game.lobbies l),
  (select jsonb_agg(k) from game.request_keys k), (select jsonb_agg(f) from game.seen_fixes f))) = 0,
  'Preflight coordinates are not stored');
select is(pg_temp.code(pg_temp.ready(pg_temp.a(), 2, fix, patch)), 'OK', 'Retry') from first;
select is(pg_temp.code(pg_temp.ready(pg_temp.a(), 2, pg_temp.fix(), patch)), 'REQUEST_CONFLICT', 'Conflicting retry') from first;
select is(l.revision, first.revision + 1, 'A retry is not a second change') from first, game.lobbies l where l.id = pg_temp.a();
select is(pg_temp.code(pg_temp.ready(pg_temp.a(), 2, pg_temp.fix('{}', '7 seconds'))), 'NOT_READY', 'Refuse a reading older than the last');

-- Not ready is a cutoff. A delayed request cannot undo it.
select is(pg_temp.code(pg_temp.ready(pg_temp.a(), 2, null)), 'OK', 'Not ready');
select ok((m).ready_version is null and (m).ready_fix_at is null, 'Clear readiness') from pg_temp.member(2) m;
select is(pg_temp.code(pg_temp.ready(pg_temp.a(), 2, fix)), 'NOT_READY', 'Refuse the same reading after not ready') from first;
select is(pg_temp.code(pg_temp.ready(pg_temp.a(), 2, pg_temp.fix())), 'NOT_READY', 'Refuse a newer reading captured before not ready');
create temporary table ahead on commit drop as select pg_temp.fix('{}', '-0.5 seconds') as fix;
select is(pg_temp.code(pg_temp.ready(pg_temp.a(), 2, fix)), 'OK', 'Ready again with a later capture') from ahead;
select is(pg_temp.code(pg_temp.ready(pg_temp.a(), 2, null)), 'OK', 'Not ready again');
select is(pg_temp.code(pg_temp.ready(pg_temp.a(), 2, fix)), 'NOT_READY', 'Refuse a used reading stamped slightly ahead') from ahead;
select is((pg_temp.member(2)).ready_version, null, 'Still not ready');
-- After a settings change a known reading may be sent again, but it keeps its
-- age even under another ID.
select is(pg_temp.code(pg_temp.ready(pg_temp.a(), 1, fix)), 'OK', 'First receipt') from first;
create function pg_temp.clear() returns void language sql as
  $$ update game.members set ready_version = null, ready_fix_at = null where guest_id = pg_temp.guest(1) $$;
select pg_temp.clear();
select is(pg_temp.code(pg_temp.ready(pg_temp.a(), 1, fix)), 'OK', 'Send the known reading again') from first;
select is((m).ready_fix_at, (fix ->> 'capturedAt')::timestamptz, 'Age it from its capture') from first, pg_temp.member(1) m;
select pg_temp.clear();
select is(pg_temp.code(pg_temp.ready(pg_temp.a(), 1, fix || jsonb_build_object('fixId', gen_random_uuid()))), 'OK', 'Send it with a new ID') from first;
select is((m).ready_fix_at, (fix ->> 'capturedAt')::timestamptz, 'A new ID does not make it fresh') from first, pg_temp.member(1) m;
update game.members set withdrawn_at = clock_timestamp(), ready_version = null, ready_fix_at = null where guest_id = pg_temp.guest(2);
select is(pg_temp.code(pg_temp.ready(pg_temp.a(), 2, pg_temp.fix())), 'NOT_READY', 'Refuse a reading from before a withdrawal');
select is(pg_temp.code(pg_temp.ready(pg_temp.a(), 2, pg_temp.fix('{}', '-1 second'))), 'OK', 'Return with a later reading');
select is((pg_temp.member(2)).withdrawn_at, null, 'Clear the withdrawal');

-- Start validation
select ok(not pg_temp.starts(), 'Wait for everyone');
select is(pg_temp.code(pg_temp.ready(pg_temp.a(), i, pg_temp.fix())), 'OK', 'Guest ' || i || ' gets ready') from unnest(array[1, 3]) i;
select ok(pg_temp.starts(), 'Three ready players can start');
select ok(not game.ready_to_start(pg_temp.a(), clock_timestamp() + interval '11 seconds'), 'Preflight receipts expire after 10 s');
select ok(not game.ready_to_start(gen_random_uuid(), clock_timestamp()), 'Unknown lobby');
update game.lobbies set settings = settings || '{"taggerCount":2}' where id = pg_temp.a();
select ok(pg_temp.starts(), 'Two taggers among three');
update game.lobbies set settings = settings || '{"taggerCount":3}' where id = pg_temp.a();
select ok(not pg_temp.starts(), 'Keep at least one hider');
select is(pg_temp.code(pg_temp.manage(pg_temp.a(), 1, 'replace_settings', jsonb_build_object('settings', pg_temp.settings()))), 'OK', 'Change settings');
select ok(not pg_temp.starts(), 'A settings change requires fresh readiness');
select is(pg_temp.code(pg_temp.ready(pg_temp.a(), 1, pg_temp.fix(), '{"settingsVersion":1}')), 'STALE_VERSION', 'Stale readiness');
update game.members set ready_version = 2, ready_fix_at = clock_timestamp() where lobby_id = pg_temp.a();
select ok(pg_temp.starts(), 'Ready under the new version');
select is(pg_temp.code(pg_temp.manage(pg_temp.a(), 3, 'leave')), 'OK', 'One player leaves');
select ok(not pg_temp.starts(), 'Two players are too few');

-- A park edge inside the circle also bounds the preflight.
select is(pg_temp.code(pg_temp.manage(pg_temp.a(), 1, 'replace_settings', jsonb_build_object('settings', pg_temp.settings(
  '{"parkOutline":{"type":"Polygon","coordinates":[[[-0.001,-0.001],[0.001,-0.001],[0.001,0.001],[-0.001,0.001],[-0.001,-0.001]]]},"roundSeconds":[60]}')))),
  'OK', 'Use a park about 111 m to each side');
select is(pg_temp.code(pg_temp.ready(pg_temp.a(), 2, pg_temp.fix(jsonb_build_object('lng', lng), '-1.5 seconds'))), wanted, label) from (values
  (0.00096, 'NOT_READY', 'Uncertain at the park edge'), (0.0011, 'NOT_READY', 'Outside the park but inside the circle'),
  (0.0009, 'OK', 'Inside both')) t(lng, wanted, label);

-- Resume lookup
create function pg_temp.as_guest(p_guest integer) returns void language sql as $$
  select set_config('request.jwt.claims', jsonb_build_object('sub', pg_temp.guest(p_guest), 'is_anonymous', true)::text, true) $$;
select pg_temp.as_guest(2);
select results_eq('select * from game.find_lobby()', 'select pg_temp.a(), (pg_temp.member(2)).seat_id', 'Find the current lobby');
select results_eq('select * from game.find_lobby(pg_temp.a())', 'select pg_temp.a(), (pg_temp.member(2)).seat_id', 'Find a known lobby');
select is_empty('select * from game.find_lobby(gen_random_uuid())', 'Nothing for an unknown lobby');
select pg_temp.as_guest(3);
select is_empty('select * from game.find_lobby(pg_temp.a())', 'Nothing after leaving');
select pg_temp.as_guest(2);
update game.lobbies set expires_at = clock_timestamp() where id = pg_temp.a();
select is_empty('select * from game.find_lobby()', 'Nothing once expired');
update game.lobbies set expires_at = clock_timestamp() + interval '5 minutes' where id = pg_temp.a();
select is(pg_temp.code(pg_temp.manage(pg_temp.a(), 1, 'cancel')), 'OK', 'Close the lobby');
select pg_temp.as_guest(2);
select is_empty('select * from game.find_lobby()', 'A closed lobby is not current');
select isnt_empty('select * from game.find_lobby(pg_temp.a())', 'It stays readable by its ID');
update game.lobbies set expires_at = clock_timestamp() where id = pg_temp.a();
select is_empty('select * from game.find_lobby(pg_temp.a())', 'Until it expires');
create temporary table b on commit drop as select pg_temp.lobby(2, 4, 5, 6) as id;
select pg_temp.start(id) from b;
update game.lobbies set expires_at = clock_timestamp() - interval '1 hour' where id = (select id from b);
select pg_temp.as_guest(5);
select is((select lobby_id from game.find_lobby()), id, 'The waiting deadline does not apply during play') from b;
select is(pg_temp.code(pg_temp.ready(id, 5, fix)), 'PHASE_CHANGED', 'No readiness during play')
  from b cross join (values (pg_temp.fix()), (null)) t(fix);
set constraints all immediate;
select * from finish();
rollback;
