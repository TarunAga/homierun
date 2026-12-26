begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
\ir fixtures.psql
select no_plan();

-- Player 2 tags in matches 1 to 39. Players 2 and 3 tag from 40.
select clock_test.make_match(k, 4) from generate_series(1, 39) k;
select clock_test.make_match(k, 5, '{"taggerCount":2}', '{2,3}') from generate_series(40, 44) k;
set local role homierun_engine;
select game.advance(clock_test.lobby(k), clock_test.at(k, 30)) from generate_series(1, 44) k where k <> 30;

-- Tagger 2 stands at the centre. Each step moves one player:
-- player, metres east, receipt second, capture second, accuracy.
create function pg_temp.play(k integer, p_steps float8[][], p_round integer default 1) returns text language plpgsql as $$
declare s float8[];
begin
  foreach s slice 1 in array p_steps loop
    perform scoring_test.sync(k, s[1]::integer, s[3]::numeric, scoring_test.fix(k, s[4]::numeric, s[2], s[5]), p_round);
  end loop;
  return coalesce(scoring_test.outcomes(k), 'none');
end $$;
create function pg_temp.pairs(k integer) returns bigint language sql volatile return (
  select count(*) from game.pair_evidence p join game.matches m on m.id = p.match_id where m.lobby_id = clock_test.lobby(k));

-- T06: distances
select is(pg_temp.play(k, array[[2,0,40,40,5],[1,m,40,40,5],[2,0,43,43,5],[1,m,43,43,5]]), expected, format('Two good pairs 3 s apart at %s m', m))
from (values (1, 24, '01 caught'), (2, 25, '01 caught'), (3, 26, 'none'), (4, 25.01, 'none')) v(k, m, expected);
select is((select tagger_seat_id from game.outcomes where seat_id = clock_test.seat(1, 1)), clock_test.seat(1, 2), 'The catch names its tagger');
select is((select count(*) from game.outcomes where seat_id = clock_test.seat(1, 1)), 1::bigint, 'One catch');
select is(pg_temp.pairs(1), 0::bigint, 'No evidence is left about a caught hider');
select is(scoring_test.revision(1), 12::bigint, 'Round one stays silent');

-- T06: invalid evidence
select is(pg_temp.play(5, '{{2,0,40,40,5},{1,24,40,40,5}}'), 'none', 'One observation');
select scoring_test.sync(6, 2, 40, scoring_test.fix(6, 40, 0, 5, scoring_test.uuid(5, 1))), scoring_test.sync(6, 1, 40, scoring_test.fix(6, 40, 24, 5, scoring_test.uuid(5, 2))),
  scoring_test.sync(6, 2, 43, scoring_test.fix(6, 43, 0, 5, scoring_test.uuid(5, 1))), scoring_test.sync(6, 1, 43, scoring_test.fix(6, 43, 24, 5, scoring_test.uuid(5, 2)));
select is(scoring_test.outcomes(6), null, 'Duplicated readings');
select is(pg_temp.play(7, '{{2,0,40,40,5},{1,24,40,40,5},{1,24,43,43,5}}'), 'none', 'A reused counterpart waits');
select is(pg_temp.pairs(7), 1::bigint, 'With its first observation intact');
select is(pg_temp.play(7, '{{2,0,44,44,5}}'), '01 caught', 'And completes when the other player moves on');
select is(pg_temp.play(8, '{{2,0,46,46,5},{1,24,46,40,5},{2,0,52,52,5},{1,24,52,46,5}}'), 'none', '6 s pair skew');
select is(pg_temp.play(9, '{{2,0,40,40,5},{1,24,40,40,5},{1,24,42,42,5},{2,0,47,47,5}}'), '01 caught', '5 s pair skew');
select is(pg_temp.play(31, '{{2,0,40,40,5},{1,24,40,40,5},{1,24,42,42,5},{2,0,47.001,47.001,5}}'), 'none', 'Just over 5 s');
select is(pg_temp.play(10, '{{2,0,43,43,5},{1,24,51,40,5},{2,0,46,46,5},{1,24,54,43,5}}'), 'none', '11 s old sample');
select is(pg_temp.play(11, '{{2,0,40,40,5},{1,24,40,40,13},{2,0,43,43,5},{1,24,43,43,13}}'), 'none', '13 m hider accuracy');
select is(pg_temp.play(12, '{{2,0,40,40,13},{1,24,40,40,5},{2,0,43,43,13},{1,24,43,43,5}}'), 'none', '13 m tagger accuracy');
select is(pg_temp.play(13, '{{2,0,40,40,12.5},{1,24,40,40,12.5},{2,0,43,43,12.5},{1,24,43,43,12.5}}'), '01 caught', '12.5 m is good enough');
select pg_temp.play(14, '{{2,0,40,40,5},{1,24,40,40,5}}'), scoring_test.stop(14, 1, 42, 1);
select is(pg_temp.pairs(14), 0::bigint, 'Withdrawal removes the pair');
select is(pg_temp.play(14, '{{2,0,43,43,5},{1,24,43,41.5,5}}'), 'none', 'Withdrawn consent');
select is(pg_temp.play(14, '{{1,24,44.001,44.001,5}}'), 'none', 'Coming back starts again');
select is(pg_temp.play(14, '{{2,0,46,46,5},{1,24,47,47,5}}'), '01 caught', 'And can lead to a catch');
select pg_temp.play(15, '{{2,0,40,40,5},{1,24,40,40,5}}');
reset role;
select is(scoring_test.rpc('sync_v1', clock_test.guest(15, 1), jsonb_build_object('requestId', gen_random_uuid(), 'lobbyId', clock_test.lobby(15),
  'knownRevision', 12, 'roundIndex', 1, 'fix', scoring_test.fix(15, 43, 24) || '{"lat":91}')) ->> 'code', 'INVALID_INPUT', 'Impossible coordinates');
set local role homierun_engine;
select is(scoring_test.outcomes(15), null, 'Score nothing');

-- Spacing and expiry
select is(pg_temp.play(16, '{{2,0,40,40,5},{1,24,40,40,5},{2,0,41.999,41.999,5},{1,24,43,43,5}}'), 'none', 'One player moved on by under 2 s');
select is(pg_temp.play(17, '{{2,0,40,40,5},{1,24,40,40,5},{2,0,42,42,5},{1,24,42,42,5}}'), '01 caught', 'Both by exactly 2 s');
select is(pg_temp.play(18, '{{2,0,40,40,5},{1,24,40,40,5},{2,0,48,48,5},{1,24,50,50,5}}'), '01 caught', 'Captures far apart prove nothing, so the pair waits for the slower phone');
select is(pg_temp.play(37, '{{2,0,40,40,5},{1,24,40,40,5},{2,0,43,43,5},{2,0,46,46,5},{1,24,46,46,5}}'), '01 caught', 'A phone reporting every 6 s next to one reporting every 3 s');
select is(pg_temp.play(19, '{{2,0,40,40,5},{1,24,40,40,5},{2,0,45,45,5},{1,24,50,50,5}}'), '01 caught', 'Confirmed 10 s after the first');
select is(pg_temp.play(20, '{{2,0,40,40,5},{1,24,40,40,5},{2,0,45,45,5},{1,24,50.001,50,5}}'), 'none', 'Expired just past 10 s');
select is(pg_temp.pairs(20), 1::bigint, 'That observation starts a new streak');
select is(pg_temp.play(20, '{{2,0,52,52,5},{1,24,53,53,5}}'), '01 caught', 'Which can be confirmed');

select is(pg_temp.play(38, '{{2,0,100,94,5},{1,24,100,90.1,5},{1,24,104,104,5},{2,0,109.9,109,5}}'), 'none', 'Late delivery cannot stretch a pair past 10 s of captures');

-- Work done for a hidden elimination
select is(pg_temp.play(39, '{{2,0,40,40,5},{1,24,40,40,5},{2,0,43,43,5},{1,24,43,43,5},{1,20,46,46,5}}'), '01 caught', 'A caught hider keeps reporting');
select is((select inside from game.latest_fixes where seat_id = clock_test.seat(39, 1)
  and captured_at = clock_test.at(39, 46)), true, 'And is still measured');
select is(pg_temp.pairs(39), 0::bigint, 'Without new evidence');

-- Conditions that clear a pair
select is(pg_temp.play(21, '{{2,0,40,40,5},{1,24,40,40,5},{1,26,42,42,5},{1,24,44,44,5},{2,0,44,44,5}}'), 'none', 'Moving apart starts again');
select is(pg_temp.play(22, '{{2,0,40,40,5},{1,24,40,40,5},{1,24,42,42,13},{1,24,44,44,5},{2,0,44,44,5}}'), 'none', 'So does a poor reading');
select is(pg_temp.play(23, '{{2,180,40,40,5},{1,190,40,40,5},{1,197,42,42,5},{1,190,44,44,5},{2,180,44,44,5}}'), 'none', 'So does an uncertain edge');
select is(pg_temp.play(24, '{{2,180,40,40,5},{1,197,40,40,5},{2,180,43,43,5},{1,197,43,43,5}}'), 'none', 'An uncertain hider is not caught');
select is(pg_temp.play(25, '{{2,197,40,40,5},{1,180,40,40,5},{2,197,43,43,5},{1,180,43,43,5}}'), 'none', 'An uncertain tagger catches nobody');
select is(pg_temp.play(26, '{{2,206,40,40,5},{1,190,40,40,5},{2,206,43,43,5},{1,190,43,43,5},{2,206,46,46,5},{1,190,46,46,5}}'), 'none', 'Nor does one outside');
-- An unusable counterpart cannot serve as the first of two observations.
select is(pg_temp.play(34, '{{2,206,40,40,5},{1,185,41,41,5},{2,190,43,43,5},{1,185,44,44,5}}'), 'none', 'Not an outside tagger');
select is(pg_temp.play(35, '{{1,206,40,40,5},{2,185,41,41,5},{1,190,43,43,5},{2,185,44,44,5}}'), 'none', 'Not an outside hider');
select is(pg_temp.play(36, '{{2,0,40,40,5},{1,24,51,44,5},{2,0,52,47,5},{1,24,53,48,5}}'), 'none', 'Not a reading that has since turned 11 s old');
select is(pg_temp.play(27, '{{2,190,40,40,5},{1,190,40,40,5},{1,206,43,43,5},{2,190,43,43,5},{1,206,46,46,5},{2,190,46,46,5}}'), '01 disqualified',
  'Leaving beats a catch');
select is(pg_temp.play(28, '{{3,0,40,40,5},{1,0,40,40,5},{3,0,43,43,5},{1,0,43,43,5}}'), 'none', 'Hiders do not catch each other');

-- Everyone together
select is(pg_temp.play(29, '{{1,5,40,40,5},{3,10,40,40,5},{2,0,40,40,5},{1,5,43,43,5},{3,10,43,43,5},{2,0,43,43,5}}'), '01 caught, 03 caught',
  'One reading can confirm several catches');
-- Dispersal scores nothing, whichever round is claimed.
create function pg_temp.crowd(k integer, p_second numeric, p_round integer) returns text language sql as $$
  select string_agg(distinct coalesce(r ->> 'code', 'ok'), ',') from generate_series(1, 4) i
  cross join lateral scoring_test.sync(k, i, p_second, scoring_test.fix(k, p_second, i), p_round) r $$;
select is(pg_temp.crowd(30, 20, null) || pg_temp.crowd(30, 23, 1) || pg_temp.crowd(30, 26, 1) || pg_temp.crowd(30, 29, null),
  'PHASE_CHANGEDPHASE_CHANGEDPHASE_CHANGEDPHASE_CHANGED', 'Standing together during dispersal is refused');
select is(scoring_test.outcomes(30), null, 'And scores nothing');
select is(clock_test.evidence(30), 0::bigint, 'And leaves no evidence');
select is(pg_temp.play(30, '{{2,0,31,29,5},{1,5,31,29,5},{2,0,32,32,5},{1,5,32,32,5}}'), 'none', 'Movement from dispersal does not count in round one');
select is(pg_temp.play(30, '{{2,0,34,34,5},{1,5,34,34,5}}'), '01 caught', 'Two fresh observations do');

-- Attribution
select is(pg_temp.play(40, '{{2,0,40,40,5},{3,0,40,40,5},{1,5,40,40,5},{3,0,43,43,5},{2,0,43,43,5},{1,5,43,43,5}}'), '01 caught', 'Two taggers, one catch');
select is((select tagger_seat_id from game.outcomes where seat_id = clock_test.seat(40, 1)), clock_test.seat(40, 2), 'The lowest seat gets it');
select is(pg_temp.play(41, '{{2,0,40,40,5},{3,0,40,40,5},{1,5,40,40,5},{1,5,43,43,5},{3,0,43,43,5},{2,0,43,43,5}}'), '01 caught', 'First confirmation wins');
select is((select tagger_seat_id from game.outcomes where seat_id = clock_test.seat(41, 1)), clock_test.seat(41, 3), 'An earlier catch stands');
select is(pg_temp.play(41, '{{1,206,46,46,5},{1,206,49,49,5}}'), '01 caught', 'A caught hider cannot also be disqualified');
select is(pg_temp.play(42, '{{2,206,40,40,5},{3,190,40,40,5},{1,190,40,40,5},{2,206,43,43,5},{3,190,43,43,5},{1,190,43,43,5}}'), '01 caught', 'Out-of-zone tagger beside a good one');
select is((select tagger_seat_id from game.outcomes where seat_id = clock_test.seat(42, 1)), clock_test.seat(42, 3), 'Only the good one can score');

-- Breaks, later rounds and the early finish
select is(pg_temp.play(32, '{{2,0,328,328,5},{1,5,328,328,5}}'), 'none', 'One observation before the break');
select is(pg_temp.play(32, '{{2,0,361,361,5},{1,5,361,361,5}}', 2), 'none', 'One after it');
select is(clock_test.evidence(32), 3::bigint, 'Is a new first observation');
select is(pg_temp.play(32, '{{2,0,364,364,5}}', 2), 'none', 'Half a confirmation');
select is(r #> '{snapshot,eligible}', 'false', 'A caught player learns at once after the reveal')
  from scoring_test.sync(32, 1, 364, scoring_test.fix(32, 364, 5), 2, 13) r;
select is(scoring_test.revision(32), 14::bigint, 'One public revision');
select is((select count(*) from game.latest_fixes where seat_id = clock_test.seat(32, 1)), 0::bigint, 'A spectator position is removed');
select is(scoring_test.sync(32, 1, 367, scoring_test.fix(32, 367, 5), 2, 14) - 'serverNow',
  '{"ok":true,"deadline":"2026-01-01T10:10:00.000Z","revision":14,"tracking":null,"snapshot":null}', 'A spectator heartbeat is accepted');
select is((select count(*) from game.latest_fixes where seat_id = clock_test.seat(32, 1))
  + (select count(*) from game.members where seat_id = clock_test.seat(32, 1) and capture_watermark > clock_test.at(32, 364)), 0::bigint, 'And its reading ignored');
select pg_temp.play(32, '{{3,5,370,370,5},{4,5,370,370,5},{2,0,370,370,5},{3,5,373,373,5},{4,5,373,373,5}}', 2);
select is(r #>> '{snapshot,result,winner}', 'taggers', 'The last catch finishes the match') from scoring_test.sync(32, 2, 373, scoring_test.fix(32, 373, 0), 2, 14) r;
select is(scoring_test.revision(32), 15::bigint, 'With one public revision');
select is(clock_test.evidence(32), 0::bigint, 'And no positions');
select is(pg_temp.play(33, '{{1,5,40,40,5},{3,5,40,40,5},{4,5,40,40,5},{2,0,40,40,5},{1,5,43,43,5},{3,5,43,43,5},{4,5,43,43,5},{2,0,43,43,5}}'),
  '01 caught, 03 caught, 04 caught', 'Everyone out in round one');
select is(clock_test.phase(33), 'active 1 00:05:30', 'Round one runs on');
select is(scoring_test.sync(33, 1, 330, null, null) #>> '{snapshot,result,winner}', 'taggers', 'And ends with the result');
reset role;
select * from finish();
rollback;
