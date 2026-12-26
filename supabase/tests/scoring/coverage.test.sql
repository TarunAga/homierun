begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
\ir fixtures.psql
select no_plan();

-- One 90 second round, active from second 30 to 120. Player 2 tags, and also
-- player 3 in matches 20 to 23. Everyone stands far apart.
select clock_test.make_match(k, 3, '{"roundSeconds":[90]}') from generate_series(1, 15) k;
select clock_test.make_match(k, 4, '{"roundSeconds":[90],"taggerCount":2}', '{2,3}') from generate_series(20, 23) k;
select clock_test.make_match(k, 3, '{"roundSeconds":[90,60]}') from generate_series(30, 33) k;
set local role homierun_engine;
select game.advance(clock_test.lobby(k), clock_test.at(k, 30)) from game.lobbies l, generate_series(1, 33) k where l.id = clock_test.lobby(k);

-- Usable readings received at these seconds, captured p_lag earlier.
create function pg_temp.feed(k integer, i integer, p_seconds numeric[], p_round integer default 1,
  p_accuracy float8 default 5, p_lag numeric default 0) returns void language sql as $$
  select scoring_test.sync(k, i, s, scoring_test.fix(k, s - p_lag, 100, p_accuracy, p_bearing => i * 90), p_round)
  from unnest(p_seconds) with ordinality as t(s, n) order by n $$;
create function pg_temp.steady(k integer, p_players integer[]) returns void language sql as $$
  select pg_temp.feed(k, i, array[33, 60, 90, 117]) from unnest(p_players) i $$;
-- Hider outcomes in seat order, then the result.
create function pg_temp.finish(k integer, p_seconds numeric default 120) returns text language plpgsql as $$
begin
  perform game.advance(clock_test.lobby(k), clock_test.at(k, p_seconds));
  return (select concat_ws(' ', (select string_agg(o.reason, ' ' order by o.seat_id) from game.outcomes o where o.match_id = m.id),
    '/', m.winner, m.terminal_reason) from game.matches m where m.lobby_id = clock_test.lobby(k));
end $$;

select pg_temp.steady(k, '{2}') from generate_series(1, 14) k;
select pg_temp.steady(k, '{3}') from generate_series(1, 15) k;

select pg_temp.steady(1, '{1}');
select is(pg_temp.finish(1), 'survived survived / hiders', 'Steady readings survive');
select pg_temp.feed(2, 1, '{60,90}');
select is(c.insufficient, false, 'First receipt exactly 30 s after the start') from game.coverage c where c.seat_id = clock_test.seat(2, 1);
select pg_temp.feed(3, 1, '{60.001,90}');
select is(c.insufficient, true, 'First receipt after more than 30 s') from game.coverage c where c.seat_id = clock_test.seat(3, 1);
select is(pg_temp.finish(3), 'unverified survived / hiders', 'Remains unverified');
select pg_temp.feed(4, 1, '{40,70,100}');
select is(pg_temp.finish(4), 'survived survived / hiders', '30 s between readings');
select pg_temp.feed(5, 1, '{40,71,100}');
select is(pg_temp.finish(5), 'unverified survived / hiders', '31 s between readings');
select pg_temp.feed(6, 1, '{40,65,90}');
select is(pg_temp.finish(6), 'survived survived / hiders', '30 s before the end');
select pg_temp.feed(7, 1, '{40,65,89}');
select is(pg_temp.finish(7), 'unverified survived / hiders', '31 s before the end');
select is(pg_temp.finish(8), 'unverified survived / hiders', 'No readings at all');
select pg_temp.feed(9, 1, '{40,70,100}', 1, 13);
select is(pg_temp.finish(9), 'unverified survived / hiders', 'Poor readings are no coverage');
select pg_temp.feed(10, 1, '{60,90}', 1, 5, 9);
select is(pg_temp.finish(10), 'survived survived / hiders', 'Receipt time counts, not capture time');
-- An acknowledged duplicate, an empty heartbeat and a refused reading extend nothing.
select scoring_test.sync(11, 1, 50, scoring_test.fix(11, 50, 100, 5, scoring_test.uuid(5, 1))),
  scoring_test.sync(11, 1, 70, scoring_test.fix(11, 70, 100, 5, scoring_test.uuid(5, 1))),
  scoring_test.sync(11, 1, 75, null), scoring_test.sync(11, 1, 76, scoring_test.fix(11, 60, 100));
select is(c.round_samples || ' ' || (c.last_qualified_at = clock_test.at(11, 50))::text, '1 true', 'Only the first receipt counted')
  from game.coverage c where c.seat_id = clock_test.seat(11, 1);
select pg_temp.feed(11, 1, '{81,100}');
select is(pg_temp.finish(11), 'unverified survived / hiders', 'So the 31 s gap remains');
select pg_temp.feed(12, 1, '{40,60}'), scoring_test.stop(12, 1, 62, 1), pg_temp.feed(12, 1, '{85,110}');
select is(pg_temp.finish(12), 'survived survived / hiders', 'A short withdrawal costs nothing');
select pg_temp.feed(13, 1, '{40,60}'), scoring_test.stop(13, 1, 62, 1), pg_temp.feed(13, 1, '{91,110}');
select is(pg_temp.finish(13), 'unverified survived / hiders', 'A long one costs coverage');
-- Outside the zone is still tracked, and an elimination outranks a gap.
select scoring_test.sync(14, 1, s, scoring_test.fix(14, s, 206), 1) from unnest(array[90, 93]) s;
select is(pg_temp.finish(14), 'disqualified survived / hiders', 'An elimination outranks a gap');
select pg_temp.steady(15, '{1}');
select is(pg_temp.finish(15), 'survived survived / incomplete TAGGER_COVERAGE', 'Total tagger outage');

-- The combined tagger stream
select pg_temp.steady(k, '{1,4}') from generate_series(20, 23) k;
select scoring_test.sync(20, i, s, scoring_test.fix(20, s, 100, p_bearing => i * 90)) from (values (2, 50), (3, 75), (2, 100)) v(i, s);
select is(pg_temp.finish(20), 'survived survived / hiders', 'Taggers cover for each other');
select scoring_test.sync(21, i, s, scoring_test.fix(21, s, 100, p_bearing => i * 90)) from (values (2, 50), (3, 81), (2, 100)) v(i, s);
select is(pg_temp.finish(21), 'survived survived / incomplete TAGGER_COVERAGE', 'A 31 s gap in the combined stream');
select pg_temp.feed(22, 2, '{40,70,100}', 1, 13);
select is(pg_temp.finish(22), 'survived survived / incomplete TAGGER_COVERAGE', 'Poor tagger readings are an outage');
select scoring_test.sync(23, 2, s, scoring_test.fix(23, s, 206), 1) from unnest(array[40, 70, 100]) s;
select is(pg_temp.finish(23), 'survived survived / hiders', 'A tagger outside is still tracked');

-- Several rounds. Active play is 30-120 and 150-210.
select pg_temp.steady(k, '{1,2,3}') from generate_series(30, 32) k;
select pg_temp.feed(33, 1, '{40,100}'), pg_temp.steady(33, '{2,3}');
select pg_temp.feed(k, i, '{180}', 2) from generate_series(30, 33) k, generate_series(1, 3) i where (k, i) not in ((31, 1), (32, 1));
select pg_temp.feed(32, 1, '{180.001}', 2);
select is(pg_temp.finish(30, 210), 'survived survived / hiders', 'The break is not a gap');
select is(pg_temp.finish(31, 210), 'unverified survived / hiders', 'A whole round without readings');
select is(pg_temp.finish(32, 210), 'unverified survived / hiders', 'Each round starts its own clock');
select is(pg_temp.finish(33, 210), 'unverified survived / hiders', 'An early gap is never forgiven');
reset role;
select * from finish();
rollback;
