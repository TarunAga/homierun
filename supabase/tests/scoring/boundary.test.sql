begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
\ir fixtures.psql
select no_plan();

-- Player 2 tags in every match. Matches 20 to 23 have a park whose west edge
-- runs 100 m from the centre, well inside the 200 m circle.
select clock_test.make_match(k, 4) from generate_series(1, 16) k;
select clock_test.make_match(k, 4, jsonb_build_object('parkOutline', jsonb_build_object('type', 'Polygon', 'coordinates',
  jsonb_build_array(jsonb_build_array(jsonb_build_array(west, -0.01), '[0.01,-0.01]'::jsonb, '[0.01,0.01]'::jsonb,
    jsonb_build_array(west, 0.01), jsonb_build_array(west, -0.01))))))
  from generate_series(20, 23) k cross join (select gis.st_x(gis.st_project(
    gis.st_point(0, 0, 4326)::gis.geography, 100, radians(270))::gis.geometry) as west) edge;
set local role homierun_engine;
select game.advance(clock_test.lobby(k), clock_test.at(k, 30)) from game.lobbies l, generate_series(1, 23) k where l.id = clock_test.lobby(k);

-- Classification on each side of every threshold
create function pg_temp.side(k integer, p_m float8, p_accuracy float8, p_bearing float8 default 90) returns text language sql volatile
  return (select game.zone_side(l.settings, 200, gis.st_project(gis.st_point(0, 0, 4326)::gis.geography, p_m, radians(p_bearing)), p_accuracy)
    from game.lobbies l where l.id = clock_test.lobby(k));
select is(pg_temp.side(1, m, a, bearing), expected, format('%s m, accuracy %s m, bearing %s is %s', m, a, bearing, expected))
from (values (0, 5, 'inside'), (195, 5, 'inside'), (195.001, 5, 'uncertain'), (200, 5, 'uncertain'), (205, 5, 'uncertain'),
  (205.001, 5, 'outside'), (206, 5, 'outside'), (187.5, 12.5, 'inside'), (212.5, 12.5, 'uncertain'), (212.6, 12.5, 'outside')) v(m, a, expected)
cross join unnest(array[0, 90, 200]) bearing;
select is(pg_temp.side(20, m, a, 270), expected, format('Park edge: %s m west, accuracy %s m is %s', m, a, expected))
from (values (0, 5, 'inside'), (94.99, 5, 'inside'), (95.01, 5, 'uncertain'), (100, 5, 'uncertain'), (104.99, 5, 'uncertain'),
  (105.01, 5, 'outside'), (150, 5, 'outside'), (206, 5, 'outside')) v(m, a, expected);
select is(pg_temp.side(20, m, 5, 90), expected, format('Inside the park the circle still applies: %s m east is %s', m, expected))
from (values (195, 'inside'), (205, 'uncertain'), (206, 'outside')) v(m, expected);
select is(pg_temp.side(20, 20000000, 5, 270), 'outside', 'The far side of the world is simply outside');

-- One trace of readings from hider 1: metres, second, accuracy.
create function pg_temp.walk(k integer, p_trace float8[][], p_bearing float8 default 90, p_player integer default 1) returns text
language plpgsql as $$
declare step float8[];
begin
  foreach step slice 1 in array p_trace loop
    perform scoring_test.sync(k, p_player, step[2]::numeric, scoring_test.fix(k, step[2]::numeric, step[1], step[3], p_bearing => p_bearing));
  end loop;
  return coalesce(scoring_test.outcomes(k), 'none');
end $$;
select is(pg_temp.walk(1, '{{195,40,5},{195,43,5},{205,46,5},{205,49,5}}'), 'none', 'Inside and uncertain readings never disqualify');
select is(pg_temp.walk(1, '{{206,52,5}}'), 'none', 'One outside reading is not enough');
select is(pg_temp.walk(1, '{{206,55,5}}'), '01 disqualified', 'Two in a row are');
select is((select count(*) from game.outcomes), 1::bigint, 'Once');
select is(pg_temp.walk(1, '{{206,58,5},{206,61,5}}'), '01 disqualified', 'Staying outside adds nothing');
select is(pg_temp.walk(2, '{{206,40,5},{205,43,5},{206,46,5}}'), 'none', 'An uncertain reading resets the streak');
select is(pg_temp.walk(2, '{{195,48,5},{206,51,5}}'), 'none', 'So does an inside one');
select is(pg_temp.walk(2, '{{206,53,13},{206,56,5}}'), 'none', 'So does a poor one');
select is(pg_temp.walk(2, '{{206,59,5}}'), '01 disqualified', 'The next pair counts');
select is(pg_temp.walk(3, '{{206,40,5},{206,41.999,5}}'), 'none', 'Under 2 s apart');
select is(pg_temp.walk(3, '{{206,42,5}}'), '01 disqualified', 'Exactly 2 s from the first');
select is(pg_temp.walk(4, '{{206,40,5},{206,50.001,5}}'), 'none', 'Over 10 s apart');
select is(pg_temp.walk(4, '{{206,60.001,5}}'), '01 disqualified', 'Exactly 10 s after the new first');
select scoring_test.sync(9, 1, 42, scoring_test.fix(9, 40, 206)), scoring_test.sync(9, 1, 51, scoring_test.fix(9, 51, 206));
select is(scoring_test.outcomes(9), null, 'Captured 11 s apart but received 9 s apart');
select scoring_test.sync(5, 1, 40, scoring_test.fix(5, 40, 206, 5, scoring_test.uuid(5, 1)));
select scoring_test.sync(5, 1, 43, scoring_test.fix(5, 43, 206, 5, scoring_test.uuid(5, 1)));
select is(scoring_test.outcomes(5), null, 'The same reading sent twice is one reading');
select scoring_test.sync(5, 1, 46, null), scoring_test.stop(5, 1, 47, 1);
select is(pg_temp.walk(5, '{{206,48,5}}'), 'none', 'Withdrawal clears the streak');
select is(pg_temp.walk(6, '{{206,40,5},{206,43,5},{206,46,5}}', 90, 2), 'none', 'A tagger outside is not disqualified');
select is((select count(*) from game.exit_evidence e join game.matches m on m.id = e.match_id where m.lobby_id = clock_test.lobby(6)), 0::bigint,
  'And leaves no exit evidence');

-- Park perimeter inside the circle
select is(pg_temp.walk(20, '{{94,40,5},{94,43,5},{104,46,5},{104,49,5}}', 270), 'none', 'Inside and near a park edge');
select is(pg_temp.walk(20, '{{106,52,5},{104,55,5},{106,58,5}}', 270), 'none', 'An uncertain park reading resets the streak');
select is(pg_temp.walk(20, '{{106,61,5}}', 270), '01 disqualified', 'Leaving the park disqualifies');
select is(pg_temp.walk(21, '{{106,40,5},{106,43,5}}', 90), 'none', 'The same distance the other way is in the park');
-- The preview and the server agree about every vertex the browser draws.
select is((select count(*) from jsonb_array_elements(clock_test.view(21, 1) #> '{currentZone,boundary,coordinates,0}') p,
    game.lobbies l where l.id = clock_test.lobby(21)
    and game.zone_side(l.settings, 200, gis.st_point((p ->> 0)::float8, (p ->> 1)::float8, 4326)::gis.geography, 1) <> 'uncertain'),
  0::bigint, 'The displayed outline is the scored edge');

-- Breaks suspend checks, and a new round needs two fresh readings
select is(pg_temp.walk(7, '{{206,329,5}}'), 'none', 'One reading outside at the end of round one');
select is(scoring_test.sync(7, 1, 332, scoring_test.fix(7, 332, 206), 1) ->> 'code', 'PHASE_CHANGED', 'A break takes no readings');
select is(scoring_test.sync(7, 1, 335, scoring_test.fix(7, 335, 206), null) ->> 'code', 'PHASE_CHANGED', 'Whatever round it claims');
select is(clock_test.evidence(7), 0::bigint, 'The break forgot the first reading');
select scoring_test.sync(7, 1, 361, scoring_test.fix(7, 361, 180), 2);
select is(scoring_test.outcomes(7), null, 'Outside the smaller zone once');
select is(scoring_test.revision(7), 14::bigint, 'Nothing public yet');
select is(scoring_test.sync(7, 1, 364, scoring_test.fix(7, 364, 180), 2) #> '{snapshot,eligible}', 'false', 'The second fresh reading disqualifies at once');
select is(scoring_test.outcomes(7), '01 disqualified', '180 m is outside 170 m');
select is(scoring_test.revision(7), 15::bigint, 'After the reveal an elimination is public');
select is(scoring_test.sync(8, 1, 365, scoring_test.fix(8, 365, 164), 2) ->> 'ok', 'true', 'Inside the smaller zone');
select scoring_test.sync(8, 1, 368, scoring_test.fix(8, 368, 164), 2);
select is(scoring_test.outcomes(8), null, 'Stays in play');
reset role;
select * from finish();
rollback;
