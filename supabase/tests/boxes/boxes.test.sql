begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
\ir ../scoring/fixtures.psql
select no_plan();

-- Settings. One box 60 m east of the centre unless a test says otherwise.
create function pg_temp.boxes(variadic p_east float8[]) returns jsonb language sql immutable return
  jsonb_build_object('mysteryBoxes', (select jsonb_agg(jsonb_build_object('lat', 0, 'lng', e / 111319.4908)) from unnest(p_east) e));
create temporary table base on commit drop as select clock_test.settings() as settings;

select is(game.normalize_settings(settings) ? 'mysteryBoxes', false, 'No key without boxes') from base;
select is(game.clock_settings(settings) ? 'mysteryBoxes', false, 'Nor in a public projection') from base;
select is(game.normalize_settings(settings || pg_temp.boxes(60, -60)), settings || pg_temp.boxes(60, -60), 'Keep the boxes') from base;
select is(game.clock_settings(settings || pg_temp.boxes(60)) -> 'mysteryBoxes', pg_temp.boxes(60) -> 'mysteryBoxes', 'And publish them') from base;
select is(game.normalize_settings(settings || pg_temp.boxes(variadic array_fill(60::float8, array[10]))) is not null, true, 'Ten boxes') from base;
select is(game.normalize_settings(settings || pg_temp.boxes(east)) is not null, expected, format('A box %s m out', east))
  from base, (values (179.9, true), (180.1, false), (250, false)) v(east, expected);
select is(game.normalize_settings(settings || pg_temp.boxes(60) || '{"roundSeconds":[300],"breakSeconds":[]}'), null, 'Two rounds or more') from base;
select is(game.normalize_settings(settings || patch::jsonb), null, 'Reject ' || patch) from base cross join unnest(array[
  '{"mysteryBoxes":[]}', '{"mysteryBoxes":null}', '{"mysteryBoxes":{}}', '{"mysteryBoxes":[1]}', '{"mysteryBoxes":[null]}',
  '{"mysteryBoxes":[{"lat":0}]}', '{"mysteryBoxes":[{"lat":0,"lng":0,"power":"sonar"}]}', '{"mysteryBoxes":[{"lat":"0","lng":0}]}',
  '{"mysteryBoxes":[{"lat":91,"lng":0}]}', '{"mysteryBoxes":[{"lat":null,"lng":0}]}']) patch;
select is(game.normalize_settings(settings || pg_temp.boxes(variadic array_fill(60::float8, array[11]))), null, 'Eleven boxes') from base;
-- A park that ends 100 m east of the centre.
select is(game.normalize_settings(settings || pg_temp.boxes(east) || jsonb_build_object('parkOutline', jsonb_build_object('type', 'Polygon',
    'coordinates', jsonb_build_array(jsonb_build_array(jsonb_build_array(-0.0009, -0.0009), jsonb_build_array(100 / 111319.4908, -0.0009),
      jsonb_build_array(100 / 111319.4908, 0.0009), jsonb_build_array(-0.0009, 0.0009), jsonb_build_array(-0.0009, -0.0009)))))) is not null,
  expected, format('A box %s m out in a park that ends at 100 m', east))
  from base, (values (79, true), (81, false)) v(east, expected);

-- Matches 1 to 20 have a box. Player 2 tags, players 1, 3 and 4 hide.
select clock_test.make_match(k, 4, pg_temp.boxes(60)) from generate_series(1, 20) k;
select clock_test.make_match(21, 4);
select clock_test.make_match(22, 5, pg_temp.boxes(60) || '{"taggerCount":2}', '{2,3}');
select clock_test.make_match(23, 20, pg_temp.boxes(60) || '{"taggerCount":9}', '{1,2,3,4,5,6,7,8,9}');
select clock_test.make_match(24, 20, pg_temp.boxes(60) || '{"taggerCount":1}', '{1}');
set local role homierun_engine;
select game.advance(clock_test.lobby(k), clock_test.at(k, 30)) from generate_series(1, 24) k;

create function pg_temp.at(k integer, i integer, p_seconds numeric, p_east float8, p_round integer default 1, p_accuracy float8 default 5)
returns jsonb language sql as $$ select scoring_test.sync(k, i, p_seconds, scoring_test.fix(k, p_seconds, p_east, p_accuracy), p_round) $$;
create function pg_temp.power(k integer, i integer, p_power text) returns void language sql as $$
  update game.boxes set power = p_power where seat_id = clock_test.seat(k, i) $$;
-- A pair of readings from the tagger at the centre and hider 1, 3 seconds apart.
create function pg_temp.meet(k integer, p_seconds numeric, p_round integer) returns text language plpgsql as $$
begin
  perform pg_temp.at(k, 2, p_seconds, 0, p_round), pg_temp.at(k, 1, p_seconds, 10, p_round);
  perform pg_temp.at(k, 2, p_seconds + 3, 0, p_round), pg_temp.at(k, 1, p_seconds + 3, 10, p_round);
  return coalesce(scoring_test.outcomes(k), 'none');
end $$;

-- Collecting
select is(pg_temp.at(1, 1, 40, east, 1, accuracy) -> 'boxes', format('{"own":{"state":"%s"}}', expected)::jsonb, label) from (values
  (100, 5, 'none', 'Too far away'), (39, 5, 'none', '21 m away')) v(east, accuracy, expected, label);
select is(pg_temp.at(1, 1, 43, 60, 1, 13) -> 'boxes' #>> '{own,state}', 'none', 'A weak reading does not collect');
select is(pg_temp.at(1, 1, 46, 41) -> 'boxes', '{"own":{"state":"held"}}', '19 m away');
select is(pg_temp.at(1, 1, 49, 0) -> 'boxes', '{"own":{"state":"held"}}', 'It stays after walking on');
select is(pg_temp.at(1, 2, 49, 60) -> 'boxes', '{"own":{"state":"held"}}', 'The same box serves the tagger, with the same reply');
select is(scoring_test.sync(1, 3, 49) -> 'boxes', '{"own":{"state":"none"}}', 'Others see nothing of it');
select is(scoring_test.revision(1), 12::bigint, 'And no public revision');
select is((select count(*) from game.boxes where seat_id = clock_test.seat(1, 1)), 1::bigint, 'One box each');
select is(scoring_test.sync(21, 1, 40, scoring_test.fix(21, 40, 60, 5)) ? 'boxes', false, 'A game without boxes replies as before');

-- An eliminated player collects like the others and hears the same.
select is(pg_temp.meet(2, 40, 1), '01 caught', 'Caught in round one');
select is(pg_temp.at(2, 1, 50, 60) - 'serverNow', pg_temp.at(2, 3, 50, 60) - 'serverNow' || jsonb_build_object('snapshot',
  (scoring_test.sync(2, 1, 50) -> 'snapshot')), 'A hidden elimination changes nothing about the reply');
select is(scoring_test.sync(2, 1, 335, null, null) #> '{boxes}', '{"own":{"state":"none"}}', 'After the reveal it is worth nothing');

-- A held shield must not act before the reveal.
select pg_temp.at(3, 1, 40, 60), pg_temp.power(3, 1, 'shield');
select is(pg_temp.meet(3, 50, 1), '01 caught', 'A closed box protects nobody');
select is((select used_at from game.boxes where seat_id = clock_test.seat(3, 1)), null, 'And stays unused');

-- Who gets what
select pg_temp.at(23, i, 40, 60) from generate_series(1, 20) i;
select pg_temp.at(24, i, 40, 60) from generate_series(1, 20) i;
select is((select count(*) from game.boxes b join game.assignments a using (match_id, seat_id)
  where (a.role = 'tagger') <> (b.power = 'sonar')), 0::bigint, 'Sonar goes to taggers and only to them');
select is((select count(distinct b.power) from game.boxes b join game.assignments a using (match_id, seat_id)
  where a.role = 'hider'), 2::bigint, 'Hiders get either power');

-- Shield. Round two runs from second 360 to 600.
select pg_temp.at(4, 1, 40, 60), pg_temp.power(4, 1, 'shield');
select is(scoring_test.sync(4, 1, 331, null, null) -> 'boxes', '{"own":{"state":"open","power":"shield","usedOn":null,"safeUntil":null}}', 'Opens at the reveal');
select is(scoring_test.sync(4, 2, 361, null, 2) -> 'boxes', '{"own":{"state":"none"}}', 'The tagger does not hear of it');
select is(pg_temp.meet(4, 370, 2), 'none', 'The shield takes the catch');
select is(scoring_test.sync(4, 1, 374, null, 2) -> 'boxes' -> 'own', jsonb_build_object('state', 'open', 'power', 'shield',
  'usedOn', clock_test.seat(4, 2), 'safeUntil', game.wire_time(clock_test.at(4, 403))), 'The hider is told');
select is(scoring_test.sync(4, 2, 374, null, 2) -> 'boxes', jsonb_build_object('own', '{"state":"none"}'::jsonb, 'blockedBy',
  jsonb_build_array(jsonb_build_object('seatId', clock_test.seat(4, 1), 'safeUntil', game.wire_time(clock_test.at(4, 403))))), 'So is the tagger');
select is(scoring_test.sync(4, 3, 374, null, 2) -> 'boxes', '{"own":{"state":"none"}}', 'Nobody else is');
select is(pg_temp.meet(4, 380, 2), 'none', 'Safe within the 30 seconds');
select is(pg_temp.meet(4, 399, 2), 'none', 'Evidence from the safe time does not count');
select is((select count(*) from game.pair_evidence p join game.matches m on m.id = p.match_id where m.lobby_id = clock_test.lobby(4)),
  0::bigint, 'No evidence is kept from it');
select is(scoring_test.sync(4, 2, 403, null, 2) -> 'boxes' ? 'blockedBy', false, 'The notice ends with it');
select is(pg_temp.meet(4, 405, 2), '01 caught', 'It works once');

-- Two taggers. The first in seat order spends the shield, the other must not finish the job in the same step.
select pg_temp.at(22, 1, 40, 60), pg_temp.power(22, 1, 'shield');
select game.advance(clock_test.lobby(22), clock_test.at(22, 360));
select pg_temp.at(22, i, 370, 0, 2) from generate_series(2, 3) i; select pg_temp.at(22, 1, 370, 10, 2);
select pg_temp.at(22, i, 373, 0, 2) from generate_series(2, 3) i; select pg_temp.at(22, 1, 373, 10, 2);
select is(scoring_test.outcomes(22), null, 'One shield holds against both taggers');
select is((select used_on from game.boxes where seat_id = clock_test.seat(22, 1)), clock_test.seat(22, 2), 'The first tagger spent it');
select is(scoring_test.sync(22, i, 374, null, 2) -> 'boxes' ? 'blockedBy', i = 2, format('Tagger %s hears of it: %s', i, i = 2))
  from generate_series(2, 3) i;

-- Two shields against one tagger. A hider who leaves the zone is out, whatever the shield.
select pg_temp.at(10, i, 40, 60), pg_temp.power(10, i, 'shield') from unnest('{1,3}'::integer[]) i;
select game.advance(clock_test.lobby(10), clock_test.at(10, 360));
select pg_temp.at(10, i, s, 10, 2) from unnest('{370,373}'::numeric[]) s, unnest('{1,3}'::integer[]) i;
select pg_temp.at(10, 2, 371, 0, 2), pg_temp.at(10, 2, 374, 0, 2);
select pg_temp.at(10, i, 375, 10, 2) from unnest('{1,3}'::integer[]) i;
select is((select array_agg(b.value ->> 'seatId' order by 1) from jsonb_array_elements(
    scoring_test.sync(10, 2, 376, null, 2) #> '{boxes,blockedBy}') b(value)),
  array[clock_test.seat(10, 1), clock_test.seat(10, 3)]::text[], 'The tagger hears of both');
select pg_temp.at(10, 1, 380, 190, 2), pg_temp.at(10, 1, 383, 190, 2);
select is(scoring_test.outcomes(10), '01 disqualified', 'Out while the safe time lasts');
select is((select array_agg(b.value ->> 'seatId') from jsonb_array_elements(
    scoring_test.sync(10, 2, 384, null, 2) #> '{boxes,blockedBy}') b(value)),
  array[clock_test.seat(10, 3)]::text[], 'And no longer called safe');

-- The shield does nothing outside the zone, whose radius is 170 m here.
select pg_temp.at(5, 1, 40, 60), pg_temp.power(5, 1, 'shield');
select game.advance(clock_test.lobby(5), clock_test.at(5, 360));
select pg_temp.at(5, 1, 370, 190, 2), pg_temp.at(5, 1, 373, 190, 2);
select is(scoring_test.outcomes(5), '01 disqualified', 'Leaving the zone still counts');

-- Boxes are only for round one.
select game.advance(clock_test.lobby(6), clock_test.at(6, 360));
select is(pg_temp.at(6, 1, 370, 60, 2) -> 'boxes' #>> '{own,state}', 'none', 'Too late in round two');

-- Danger sense: catch distance plus 50 m
select pg_temp.at(7, 1, 40, 60), pg_temp.power(7, 1, 'danger');
select game.advance(clock_test.lobby(7), clock_test.at(7, 360));
select pg_temp.at(7, 2, 370, 0, 2);
select is(pg_temp.at(7, 1, 370, 76, 2) -> 'boxes' -> 'own', '{"state":"open","power":"danger","near":false}', '76 m from the tagger');
select is(pg_temp.at(7, 1, 373, 74, 2) -> 'boxes' #>> '{own,near}', 'true', '74 m from the tagger');
select pg_temp.at(7, 3, 379, 74, 2);
select is(pg_temp.at(7, 1, 381, 74, 2) -> 'boxes' #>> '{own,near}', 'false', 'An 11 s old tagger reading is no warning, nor is a hider');

-- Sonar: pulses at 30, 90 and 150 seconds of the round
select pg_temp.at(8, 2, 40, 60);
select game.advance(clock_test.lobby(8), clock_test.at(8, 360));
select pg_temp.at(8, 1, 385, 40, 2), pg_temp.at(8, 3, 385, 90, 2);
select is(pg_temp.at(8, 2, 389, 0, 2) -> 'boxes' -> 'own', '{"state":"open","power":"sonar","pulse":null,"withinM":null}', 'Quiet for 30 seconds');
select is(pg_temp.at(8, 2, 391, 0, 2) -> 'boxes' -> 'own', '{"state":"open","power":"sonar","pulse":40,"withinM":50}', 'The nearest hider is 40 m away');
select pg_temp.at(8, 1, 440, 150, 2), pg_temp.at(8, 3, 440, 90, 2);
select is(pg_temp.at(8, 2, 441, 0, 2) -> 'boxes' #>> '{own,withinM}', '50', 'It says nothing new between pulses');
select is(scoring_test.sync(8, 2, 455, null, 2) -> 'boxes' #>> '{own,pulse}', '40', 'A pulse waits for an own reading');
select pg_temp.at(8, 3, 456, 120, 2);
select is(pg_temp.at(8, 2, 457, 0, 2) -> 'boxes' -> 'own', '{"state":"open","power":"sonar","pulse":41,"withinM":200}', 'The next pulse looks again');
select is(pg_temp.at(8, 2, 515, 0, 2) -> 'boxes' -> 'own', '{"state":"open","power":"sonar","pulse":42,"withinM":null}', 'Old hider readings do not count');
select is(scoring_test.sync(8, 2, 601, null, null) -> 'boxes' #>> '{own,pulse}', '42', 'A break keeps the last answer');
select game.advance(clock_test.lobby(8), clock_test.at(8, 630));
select is(scoring_test.sync(8, 2, 640, null, 3) #>> '{snapshot,roundIndex}', '3', 'Round three');
select is(scoring_test.sync(8, 2, 640, null, 3) -> 'boxes' -> 'own', '{"state":"open","power":"sonar","pulse":null,"withinM":null}', 'A new round forgets the last answer');
-- A hider who is out no longer counts.
select pg_temp.at(9, 2, 40, 60), game.advance(clock_test.lobby(9), clock_test.at(9, 360));
select is(pg_temp.meet(9, 370, 2), '01 caught', 'Without a shield the catch counts');
select pg_temp.at(9, 4, 390, 80, 2);
select is(pg_temp.at(9, 2, 391, 0, 2) -> 'boxes' #>> '{own,withinM}', '100', 'Sonar skips a caught hider');

-- Whoever stops sharing may come back, so the box stays and still opens.
select pg_temp.at(11, 1, 40, 60), scoring_test.stop(11, 1, 42, 1);
select is(scoring_test.sync(11, 1, 43) -> 'boxes', '{"own":{"state":"held"}}', 'Stop sharing changes nothing to see');
select is(scoring_test.sync(11, 1, 335, null, null) -> 'boxes' #>> '{own,state}', 'open', 'Stopping is not being out');

-- The end
set local role postgres;
delete from game.lobbies where id = clock_test.lobby(4);
select is((select count(*) from game.boxes where seat_id = clock_test.seat(4, 1)), 0::bigint, 'A used shield goes with the lobby');
select is(scoring_test.sync(9, 1, 2000, null, null) ? 'boxes', false, 'No boxes in a finished game');
select is(has_table_privilege('authenticated', 'game.boxes', 'select'), false, 'Players cannot read the table');
select is(has_function_privilege('authenticated', p.oid, 'execute'), false, p.proname || ' is private')
  from pg_proc p where p.pronamespace = 'game'::regnamespace and p.proname ~ 'box|shield';
select * from finish();
rollback;
