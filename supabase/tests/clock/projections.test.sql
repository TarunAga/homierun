begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
\ir fixtures.psql
select no_plan();

select clock_test.make_lobby(1, 3, '{"internalNote":"never send","parkOutline":null}');
select clock_test.make_match(2, 4);
select clock_test.make_match(3, 3, '{"roundSeconds":[60]}');
select clock_test.make_match(4, 3, '{"parkOutline":{"type":"Polygon",
  "coordinates":[[[-0.001,-0.01],[0.01,-0.01],[0.01,0.01],[-0.001,0.01],[-0.001,-0.01]]]}}');
create function pg_temp.sealed(p_phase text, p_extra jsonb) returns jsonb language sql as $$
  select jsonb_build_object('lobbyId', clock_test.lobby(2), 'leaderSeatId', clock_test.seat(2, 1),
    'revision', 11, 'phase', p_phase, 'settingsVersion', 1, 'settings', clock_test.settings(),
    'matchId', '30000000-0000-4000-8000-000000000002', 'currentZone', '{"radiusM":200,"boundary":null}'::jsonb,
    'nextZone', '{"radiusM":170,"boundary":null}'::jsonb, 'roster', (select jsonb_agg(jsonb_build_object(
      'seatId', clock_test.seat(2, i), 'name', 'Player ' || i) order by i) from generate_series(1, 4) i)) || p_extra $$;
set local role homierun_engine;

-- Wire time
select is(game.wire_time('2026-01-01T12:00:00+02'), '2026-01-01T10:00:00.000Z', 'UTC with three digits');
select is(game.wire_time('2026-01-01T10:05:29.999999Z'), '2026-01-01T10:05:29.999Z', 'Never round up to a deadline');
set local timezone = 'Asia/Kolkata';
select is(game.wire_time('2026-01-01T10:00:00.5Z'), '2026-01-01T10:00:00.500Z', 'Session time zone is irrelevant');
select is(game.wire_time(null), null, 'No deadline');

-- Waiting room
update game.members set ready_version = null, ready_fix_at = null where seat_id = clock_test.seat(1, 2);
select is(clock_test.view(1, 2), jsonb_build_object(
  'lobbyId', clock_test.lobby(1), 'selfSeatId', clock_test.seat(1, 2), 'leaderSeatId', clock_test.seat(1, 1),
  'revision', 10, 'phase', 'waiting', 'deadline', null, 'settingsVersion', 1,
  'settings', clock_test.settings(), 'roster', jsonb_build_array(
    jsonb_build_object('seatId', clock_test.seat(1, 1), 'name', 'Player 1', 'ready', true),
    jsonb_build_object('seatId', clock_test.seat(1, 2), 'name', 'Player 2', 'ready', false),
    jsonb_build_object('seatId', clock_test.seat(1, 3), 'name', 'Player 3', 'ready', true))),
  'Waiting shows readiness and only the listed settings');
update game.lobbies set settings_version = 2 where id = clock_test.lobby(1);
select ok(not exists (select from jsonb_array_elements(clock_test.view(1, 1) -> 'roster') s
  where s -> 'ready' <> 'false'), 'Readiness belongs to one settings version');
select is(clock_test.view(1, 9), null, 'No projection for an unknown seat');
select is(game.snapshot(clock_test.lobby(1), clock_test.seat(2, 1)), null, 'No projection for a seat elsewhere');

-- Sealed phases. Give the match every secret it could leak.
select clock_test.eliminate(2, 1, 1);
select clock_test.eliminate(2, 3, 1, 'disqualified');
update game.coverage set insufficient = true where match_id = (select id from game.matches where lobby_id = clock_test.lobby(2));
select is(clock_test.view(2, i) - 'selfSeatId', pg_temp.sealed('dispersal', '{"deadline":"2026-01-01T10:00:30.000Z"}'),
  'Dispersal is identical and sealed for player ' || i) from generate_series(1, 4) i;
update game.matches set phase = 'active', round_index = 1, deadline = clock_test.at(2, 330) where lobby_id = clock_test.lobby(2);
select is(clock_test.view(2, i) - 'selfSeatId',
  pg_temp.sealed('active', '{"deadline":"2026-01-01T10:05:30.000Z","roundIndex":1}'),
  'Round one is identical and sealed for player ' || i) from generate_series(1, 4) i;

-- After the reveal
update game.matches set phase = 'intermission', deadline = clock_test.at(2, 360), revealed_at = clock_test.at(2, 330)
  where lobby_id = clock_test.lobby(2);
select is(clock_test.view(2, 4) -> 'roster', jsonb_build_array(
    jsonb_build_object('seatId', clock_test.seat(2, 1), 'name', 'Player 1', 'role', 'hider', 'outcome', 'caught'),
    jsonb_build_object('seatId', clock_test.seat(2, 2), 'name', 'Player 2', 'role', 'tagger', 'outcome', null),
    jsonb_build_object('seatId', clock_test.seat(2, 3), 'name', 'Player 3', 'role', 'hider', 'outcome', 'disqualified'),
    jsonb_build_object('seatId', clock_test.seat(2, 4), 'name', 'Player 4', 'role', 'hider', 'outcome', null)),
  'Roles and accumulated outcomes in seat order, without the catcher');
select is((select jsonb_agg(clock_test.view(2, i) -> 'eligible' order by i) from generate_series(1, 4) i),
  '[false,true,false,true]', 'Own eligibility only');
select ok(v -> 'currentZone' = '{"radiusM":170,"boundary":null}' and v -> 'nextZone' = '{"radiusM":144.5,"boundary":null}'
  and not v ? 'roundIndex', 'A break targets the next zone') from clock_test.view(2, 1) v;
update game.matches set phase = 'active', round_index = 5, deadline = clock_test.at(2, 1027) where lobby_id = clock_test.lobby(2);
select ok(v -> 'currentZone' = '{"radiusM":104.401,"boundary":null}' and v -> 'nextZone' = 'null'
  and v -> 'roundIndex' = '5', 'The final round has no next zone') from clock_test.view(2, 1) v;
select is(clock_test.view(3, 1) -> 'nextZone', 'null'::jsonb, 'Single round has no next zone during dispersal');

-- Clipped parks
select ok(v #>> '{currentZone,boundary,type}' = 'Polygon'
  and (select count(*) from jsonb_object_keys(v #> '{currentZone,boundary}')) = 2
  and jsonb_array_length(v #> '{currentZone,boundary,coordinates}') = 1
  and v #> '{currentZone,boundary,coordinates,0,0}' = v #> '{currentZone,boundary,coordinates,0,-1}',
  'A clipped zone is one closed GeoJSON ring') from clock_test.view(4, 1) v;
update game.lobbies set settings = jsonb_set(settings, '{parkOutline,extra}', '1') where id = clock_test.lobby(4);
select ok(not (clock_test.view(4, 1) #> '{settings,parkOutline}') ? 'extra', 'Park outline carries allowed keys only');

-- Envelope
select is(game.reply(clock_test.lobby(2), clock_test.seat(2, 1), clock_test.at(2, 1000.0004), 'good', 11),
  '{"ok":true,"serverNow":"2026-01-01T10:16:40.000Z","deadline":"2026-01-01T10:17:07.000Z","revision":11,
    "tracking":"good","snapshot":null}', 'Current revision needs no snapshot');
select is(r -> 'snapshot', clock_test.view(2, 1), 'Any other known revision gets the full projection')
  from (values (null::bigint), (10), (12)) v(known)
  cross join lateral game.reply(clock_test.lobby(2), clock_test.seat(2, 1), now(), null, known) r;
select throws_ok(format($$select game.reply(%L, %L, now(), 'caught')$$, clock_test.lobby(2), clock_test.seat(2, 1)),
  '22023', 'INVALID_INPUT', 'Tracking is limited to four public words');
select throws_ok(format('select game.reply(%L, %L, now())', clock_test.lobby(2), clock_test.seat(1, 1)),
  '22023', 'INVALID_INPUT', 'No envelope without a seat');
reset role;

-- The clock never widens what guests can execute. Other packets' RPCs may
-- also be present, so check the shape of every grant instead of a fixed list.
select ok(not exists (select from pg_proc p where p.pronamespace in ('game'::regnamespace, 'api'::regnamespace)
  and has_function_privilege('anon', p.oid, 'execute')), 'Signed-out callers can execute nothing');
select is_empty($$
  select p.proname from pg_proc p where p.pronamespace = 'game'::regnamespace
    and has_function_privilege('authenticated', p.oid, 'execute')
    and not (p.prosecdef and p.proowner = 'homierun_engine'::regrole and exists (
      select from pg_proc w where w.pronamespace = 'api'::regnamespace and w.proname = p.proname
        and not w.prosecdef and w.proargtypes = p.proargtypes and w.prorettype = p.prorettype))
$$, 'Guests reach only definer implementations bound to a public wrapper');
select ok(not has_schema_privilege('homierun_engine', 'game', 'create')
  and not has_schema_privilege('homierun_engine', 'api', 'create'), 'Creation privilege was revoked');
select is_empty($$
  select p.proname from pg_proc p where p.pronamespace in ('game'::regnamespace, 'api'::regnamespace)
    and p.proowner = 'homierun_engine'::regrole
    and not coalesce('search_path=""' = any(p.proconfig), false)
$$, 'Every engine function pins an empty search path');
select * from finish();
rollback;
