begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
\ir ../scoring/fixtures.psql
select no_plan();

-- Settings
create temporary table base on commit drop as select clock_test.settings() as settings;
select is(game.normalize_settings(settings) ?| array['snitch','taunt'], false, 'No key when off') from base;
select is(game.clock_settings(settings) ?| array['snitch','taunt'], false, 'Nor in a public projection') from base;
select check_ from base, unnest(array['{"snitch":true}', '{"taunt":true}', '{"snitch":true,"taunt":true}']::jsonb[]) on_,
  lateral (values (is(game.normalize_settings(settings || on_), settings || on_, 'Keep ' || on_::text)),
    (is(game.clock_settings(settings || on_) @> on_, true, 'And publish ' || on_::text))) v(check_);
select is(game.normalize_settings(settings || patch::jsonb), null, 'Reject ' || patch) from base cross join unnest(array[
  '{"snitch":false}', '{"snitch":null}', '{"taunt":1}', '{"taunt":"true"}', '{"snitch":true,"extra":1}',
  '{"snitch":true,"roundSeconds":[300],"breakSeconds":[]}', '{"taunt":true,"startRadiusM":1}']) patch;
select is(game.normalize_settings(v), null, 'Not an object') from unnest(array[null, '[]', '1', 'null']::jsonb[]) v;

-- Player 2 tags, everybody else hides. Round two runs from second 360 to 600 with 170 m.
select clock_test.make_match(k, 5, '{"snitch":true}') from generate_series(1, 9) k;
select clock_test.make_match(k, 5, '{"taunt":true}') from generate_series(10, 19) k;
select clock_test.make_match(20, 5);
select clock_test.make_match(21, 4, '{"snitch":true}');
select clock_test.make_match(22, 5, '{"snitch":true,"taunt":true,"roundSeconds":[300,240],"breakSeconds":[30]}');
select clock_test.make_match(23, 5, '{"snitch":true,"mysteryBoxes":[{"lat":0,"lng":0.0005}]}');
select clock_test.make_match(24, 6, '{"snitch":true,"taunt":true,"taggerCount":2}', '{2,3}');
set local role homierun_engine;
select game.advance(clock_test.lobby(k), clock_test.at(k, 30)) from generate_series(1, 24) k;

create function pg_temp.at(k integer, i integer, p_seconds numeric, p_m float8, p_round integer default 2, p_bearing float8 default 90,
  p_accuracy float8 default 5) returns jsonb language sql as $$
  select scoring_test.sync(k, i, p_seconds, scoring_test.fix(k, p_seconds, p_m, p_accuracy, p_bearing => p_bearing), p_round) $$;
-- Readings 3 seconds apart from the tagger at the centre and one hider beside them.
create function pg_temp.meet(k integer, i integer, p_seconds numeric, p_round integer default 2) returns text language plpgsql as $$
begin
  perform pg_temp.at(k, 2, p_seconds, 0, p_round), pg_temp.at(k, i, p_seconds, 10, p_round);
  perform pg_temp.at(k, 2, p_seconds + 3, 0, p_round), pg_temp.at(k, i, p_seconds + 3, 10, p_round);
  return coalesce(scoring_test.outcomes(k), 'none');
end $$;
create function pg_temp.move(k integer, i integer, p_seconds numeric, p_move text, p_sound text default null,
  p_request uuid default gen_random_uuid()) returns jsonb language plpgsql as $$
begin
  perform scoring_test.claims(clock_test.guest(k, i));
  return game.play_move(jsonb_strip_nulls(jsonb_build_object('requestId', p_request, 'lobbyId', clock_test.lobby(k),
    'move', p_move, 'sound', p_sound)), clock_test.seat(k, i), clock_test.at(k, p_seconds));
end $$;
create function pg_temp.moves(k integer, i integer, p_seconds numeric, p_round integer default 2) returns jsonb language sql as $$
  select scoring_test.sync(k, i, p_seconds, null, p_round) -> 'moves' $$;
create function pg_temp.time(k integer, p_seconds numeric) returns text language sql stable return game.wire_time(clock_test.at(k, p_seconds));

-- Before the reveal there is nothing, for anybody.
select is(scoring_test.sync(24, i, 40) ? 'moves', false, 'Round one shows nothing to player ' || i) from generate_series(1, 6) i;
select is(pg_temp.move(24, i, 40, m, case m when 'taunt' then 'laugh' end), '{"ok":false,"code":"PHASE_CHANGED"}', format('Player %s cannot %s in round one', i, m))
  from generate_series(1, 3) i, unnest(array['snitch','accept','taunt']) m;
select is(pg_temp.meet(9, 1, 40, 1), '01 caught', 'A secret catch counts at once');
select is((select count(*) from game.snitches where seat_id = clock_test.seat(9, 1)), 0::bigint, 'Without an offer');
select is(pg_temp.move(9, 1, 50, 'snitch'), '{"ok":false,"code":"PHASE_CHANGED"}', 'And without a hint');
select is(pg_temp.moves(9, 1, 335, null), '{}', 'A spectator hears nothing');
select is(pg_temp.moves(9, 3, 335, null), '{}', 'Nothing to say yet');

-- An offer that nobody answers
select game.advance(clock_test.lobby(k), clock_test.at(k, 360)) from generate_series(1, 24) k;
create temporary table before on commit drop as select scoring_test.revision(1) as revision;
select is(pg_temp.meet(1, 1, 370), 'none', 'The catch waits for an answer');
select is(pg_temp.moves(1, 1, 374), jsonb_build_object('offer', jsonb_build_object('seatId', clock_test.seat(1, 2), 'until', pg_temp.time(1, 386))), 'The hider is asked');
select is(pg_temp.moves(1, 2, 374), jsonb_build_object('caught', jsonb_build_array(jsonb_build_object('seatId', clock_test.seat(1, 1), 'until', pg_temp.time(1, 386)))), 'The tagger is told');
select is(pg_temp.moves(1, i, 374), '{}', 'Nobody else is') from unnest(array[3, 4, 5]) i;
select is(pg_temp.meet(1, 1, 377), 'none', 'No second catch meanwhile');
select is(pg_temp.moves(1, 3, 385.9), '{}', 'Still waiting');
select is(scoring_test.outcomes(1), null, 'Still in');
select is(scoring_test.revision(1), revision, 'No public revision so far') from before;
select is(pg_temp.move(1, 1, 386, 'snitch'), '{"ok":false,"code":"PHASE_CHANGED"}', 'Too late to answer');
select is(scoring_test.outcomes(1), '01 caught', 'Then the catch counts');
select is(scoring_test.revision(1), revision + 1, 'And is published') from before;
select is((select decided_at from game.outcomes where seat_id = clock_test.seat(1, 1)), clock_test.at(1, 386), 'As of the end of the offer');
select is(pg_temp.moves(1, 2, 387), '{}', 'The tagger waits no longer');

-- Snitching. Player 3 is the only one with a reading, 84 m north of the tagger.
select is(pg_temp.meet(2, 1, 370), 'none', 'Caught');
select pg_temp.at(2, 3, 374, 84, 2, 0);
create temporary table answer on commit drop as select pg_temp.move(2, 1, 375, 'snitch', null, scoring_test.uuid(5, 1)) as reply;
select is(reply -> 'ok', 'true', 'Snitched') from answer;
select is(reply -> 'moves', jsonb_build_object('safe',
  jsonb_build_object('seatId', clock_test.seat(2, 2), 'until', pg_temp.time(2, 395))), 'A head start of 20 seconds') from answer;
select is(pg_temp.moves(2, 2, 376), jsonb_build_object(
  'blocked', jsonb_build_array(jsonb_build_object('seatId', clock_test.seat(2, 1), 'until', pg_temp.time(2, 395), 'by', 'snitch')),
  'clues', jsonb_build_array(jsonb_build_object('kind', 'snitch', 'seatId', clock_test.seat(2, 3), 'sound', null,
    'direction', 'north', 'aboutM', 80, 'until', pg_temp.time(2, 405)))), 'The tagger gets a rough position');
select is(pg_temp.moves(2, 3, 376), jsonb_build_object('snitchedOn', jsonb_build_object('until', pg_temp.time(2, 405))), 'The other hider is warned');
select is(strpos((scoring_test.sync(2, 3, 376, null, 2) - 'snapshot')::text, clock_test.seat(2, 1)::text), 0, 'Without a name');
select is(pg_temp.moves(2, i, 376), '{}', 'Nobody else hears of it') from unnest(array[4, 5]) i;
select is(pg_temp.move(2, 1, 377, 'snitch', null, scoring_test.uuid(5, 1)) -> 'ok', 'true', 'A retry is fine');
select is(pg_temp.move(2, 1, 377, 'accept', null, scoring_test.uuid(5, 1)) ->> 'code', 'REQUEST_CONFLICT', 'With another answer it is not');
select is(pg_temp.move(2, i, 378, 'snitch') ->> 'code', 'PHASE_CHANGED', format('Player %s has nothing to answer', i)) from generate_series(1, 3) i;
select is((select answered_at from game.snitches where seat_id = clock_test.seat(2, 1)), clock_test.at(2, 375), 'One answer');
select is(pg_temp.meet(2, 1, 388), 'none', 'Safe for the 20 seconds');
select is((select count(*) from game.pair_evidence p join game.matches m on m.id = p.match_id where m.lobby_id = clock_test.lobby(2)), 0::bigint, 'Without evidence');
select is(pg_temp.meet(2, 1, 396), '01 caught', 'One chance in a game');
select is(pg_temp.moves(2, 3, 405), '{}', 'The warning ends');
select is(pg_temp.moves(2, 2, 405), '{}', 'So does the clue');

-- Nobody has a reading. Snitching still works, the tagger learns the name only.
select is(pg_temp.meet(3, 1, 370), 'none', 'Caught');
select is(pg_temp.move(3, 1, 374, 'snitch') -> 'ok', 'true', 'Snitched on somebody without GPS');
select is((pg_temp.moves(3, 2, 375) #> '{clues,0}') - 'seatId', jsonb_build_object('kind', 'snitch', 'sound', null,
  'direction', null, 'aboutM', null, 'until', pg_temp.time(3, 404)), 'No position to tell');

-- Accepting, and too few hiders for an offer
select is(pg_temp.meet(21, 1, 370), 'none', 'Three hiders: an offer');
select is(pg_temp.move(21, 1, 375, 'accept') -> 'ok', 'true', 'Accept the catch');
select is(scoring_test.outcomes(21), '01 caught', 'Out at once');
select is(pg_temp.meet(21, 3, 380), '01 caught, 03 caught', 'Two hiders: none');

-- Leaving the zone while deciding
select is(pg_temp.meet(4, 1, 370), 'none', 'Caught');
select pg_temp.at(4, 1, 376, 190), pg_temp.at(4, 1, 379, 190);
select is(scoring_test.outcomes(4), '01 disqualified', 'The exit counts');
select is(pg_temp.moves(4, 2, 380), '{}', 'The offer is gone');
select is(pg_temp.move(4, 1, 381, 'snitch') ->> 'code', 'PHASE_CHANGED', 'And cannot be taken');
select pg_temp.moves(4, 2, 390);
select is(scoring_test.outcomes(4), '01 disqualified', 'Nor does it run out into a catch');

-- An offer ends with its round. The last one must not end in survival.
select is(pg_temp.meet(22, 1, 591), 'none', 'Caught just before the end');
select is(pg_temp.moves(22, 1, 595) #>> '{offer,until}', pg_temp.time(22, 600), 'Shorter near the deadline');
select is(scoring_test.sync(22, 3, 700, null, null) #>> '{snapshot,phase}', 'finished', 'The game ends on time');
select is(split_part(scoring_test.outcomes(22), ',', 1), '01 caught', 'Without an answer it is a catch');
select is(scoring_test.sync(22, 2, 701, null, null) ? 'moves', false, 'Nothing after the game');
select is(pg_temp.meet(5, 1, 591), 'none', 'The same before a break');
select is(scoring_test.sync(5, 3, 601, null, null) #>> '{snapshot,phase}', 'intermission', 'The break starts on time');
select is(scoring_test.outcomes(5), '01 caught', 'Caught before it');

-- Two offers at once. A hider who is deciding cannot be given away.
select is(pg_temp.meet(6, 1, 370), 'none', 'First');
select is(pg_temp.meet(6, 3, 374), 'none', 'Second');
select is(jsonb_array_length(pg_temp.moves(6, 2, 378) -> 'caught'), 2, 'The tagger waits for both');
select pg_temp.move(6, 1, 379, 'snitch');
select ok((select target_seat_id from game.snitches where seat_id = clock_test.seat(6, 1)) in (clock_test.seat(6, 4), clock_test.seat(6, 5)), 'Somebody else is given away');
select pg_temp.moves(6, 4, 400);
select is(scoring_test.outcomes(6), '03 caught', 'Only the one who did not answer is out');

-- A shield from a box goes first.
select pg_temp.at(23, 1, 361, 0);
insert into game.boxes(match_id, seat_id, power) select match_id, seat_id, 'shield' from game.assignments where seat_id = clock_test.seat(23, 1);
select is(pg_temp.meet(23, 1, 370), 'none', 'Blocked');
select is((select count(*) from game.snitches where seat_id = clock_test.seat(23, 1)), 0::bigint, 'No offer yet');
select is(pg_temp.meet(23, 1, 405), 'none', 'Caught again');
select is(pg_temp.moves(23, 1, 409) ? 'offer', true, 'Now there is one');

-- Eight directions, judged from the tagger
create function pg_temp.way(n integer) returns text language plpgsql as $$
declare match uuid := (select id from game.matches where lobby_id = clock_test.lobby(7));
begin
  perform pg_temp.at(7, 2, 370 + n * 3, 0), pg_temp.at(7, 3, 370 + n * 3, 100, 2, n * 45 + 20 * (-1) ^ n);
  perform game.leave_clue(match, clock_test.seat(7, 2), clock_test.seat(7, 3), 'snitch', null, clock_test.at(7, 370 + n * 3), '30 seconds');
  return (select direction || ' ' || about_m from game.clues where match_id = match);
end $$;
select is(pg_temp.way(n), way || ' 100', way) from unnest(array['north','northeast','east','southeast','south','southwest','west','northwest'])
  with ordinality w(way, i), lateral (select i::integer - 1 as n) x order by n;

-- Taunts
select is(pg_temp.moves(10, 1, 365), '{"taunt":{"ready":true,"shield":"none","shieldAt":null}}', 'A hider may taunt');
select is(pg_temp.moves(10, 2, 365), '{}', 'A tagger may not');
select is(pg_temp.move(10, 2, 366, 'taunt', 'laugh') ->> 'code', 'PHASE_CHANGED', 'Really not');
select is(pg_temp.move(10, 1, 366, 'taunt', 'laugh') ->> 'code', 'NOT_READY', 'It takes a reading');
select pg_temp.at(10, 1, 399, 121, 2, 180), pg_temp.at(10, 2, 399, 0);
select is(pg_temp.move(10, 1, 400, 'taunt', 'chicken') -> 'moves', jsonb_build_object('taunt',
  jsonb_build_object('ready', false, 'shield', 'earning', 'shieldAt', pg_temp.time(10, 460))), 'A shield after 60 seconds');
select is(pg_temp.moves(10, 2, 401), jsonb_build_object('clues', jsonb_build_array(jsonb_build_object('kind', 'taunt',
  'seatId', clock_test.seat(10, 1), 'sound', 'chicken', 'direction', 'south', 'aboutM', 120, 'until', pg_temp.time(10, 408)))), 'The tagger hears it');
select is(pg_temp.moves(10, 3, 401) ? 'clues', false, 'Other hiders do not');
select is(pg_temp.moves(10, 2, 408), '{}', 'For 8 seconds');
select is(pg_temp.move(10, 1, 420, 'taunt', 'laugh') ->> 'code', 'PHASE_CHANGED', 'Once per round');
select is(pg_temp.moves(10, 1, 460) #>> '{taunt,shield}', 'held', 'Earned');
select is(pg_temp.meet(10, 1, 470), 'none', 'It takes the catch');
select is(pg_temp.moves(10, 1, 474), jsonb_build_object('safe', jsonb_build_object('seatId', clock_test.seat(10, 2), 'until', pg_temp.time(10, 503)),
  'taunt', '{"ready":false,"shield":"none","shieldAt":null}'::jsonb), 'Safe for 30 seconds');
select is(pg_temp.moves(10, 2, 474), jsonb_build_object('blocked', jsonb_build_array(jsonb_build_object('seatId', clock_test.seat(10, 1),
  'until', pg_temp.time(10, 503), 'by', 'shield'))), 'The tagger is told');
select is(pg_temp.meet(10, 1, 490), 'none', 'Still safe');
select is(pg_temp.meet(10, 1, 505), '01 caught', 'It works once, and there is no offer without snitching');

-- A shield that is not earned yet does nothing.
select pg_temp.at(11, 1, 399, 100), pg_temp.move(11, 1, 400, 'taunt', 'slow');
select is(pg_temp.meet(11, 1, 455), '01 caught', 'Caught before the minute is up');

-- The minute goes on after the break, and clues end with the round.
select pg_temp.at(12, 1, 579, 100), pg_temp.at(12, 2, 579, 0), pg_temp.move(12, 1, 580, 'taunt', 'slow');
select is(pg_temp.moves(12, 1, 581) #>> '{taunt,shieldAt}', (select game.wire_time(r.starts_at + interval '40 seconds')
  from game.rounds r join game.matches m on m.id = r.match_id where m.lobby_id = clock_test.lobby(12) and r.round_index = 3), '20 seconds now, 40 in round three');
select game.advance(clock_test.lobby(12), clock_test.at(12, 600));
select is((select count(*) from game.clues c join game.matches m on m.id = c.match_id where m.lobby_id = clock_test.lobby(12)), 0::bigint, 'No clue in the break');
select is(pg_temp.moves(12, 1, 601, null) #>> '{taunt,ready}', 'false', 'No taunt in the break');
select is(pg_temp.move(12, 1, 601, 'taunt', 'slow') ->> 'code', 'PHASE_CHANGED', 'Really not');

-- Near the end of a round, and near the end of the game
select pg_temp.at(13, 1, 589, 100), pg_temp.at(13, 3, 589, 100);
select is(pg_temp.moves(13, 1, 590) #>> '{taunt,ready}', 'true', '10 seconds left');
select is(pg_temp.moves(13, 1, 590.1) #>> '{taunt,ready}', 'false', 'Less than that');
select is(pg_temp.move(13, 1, 590.1, 'taunt', 'laugh') ->> 'code', 'PHASE_CHANGED', 'Too late');
select clock_test.make_match(25, 4, '{"taunt":true,"roundSeconds":[300,240],"breakSeconds":[30]}') from (select set_config('role', 'postgres', true)) x;
set local role homierun_engine;
select game.advance(clock_test.lobby(25), clock_test.at(25, 360)), pg_temp.at(25, 1, 559, 100);
select is(pg_temp.move(25, 1, 560, 'taunt', 'laugh') #> '{moves,taunt}', '{"ready":false,"shield":"none","shieldAt":null}', 'No time left to earn it');

-- Two taunts are one shield.
select pg_temp.at(14, 1, 369, 100), pg_temp.move(14, 1, 370, 'taunt', 'laugh');
insert into game.taunts(match_id, round_index, seat_id, shield_at)
  select match_id, 1, seat_id, clock_test.at(14, 380) from game.taunts where seat_id = clock_test.seat(14, 1);
select is(pg_temp.meet(14, 1, 435), 'none', 'Blocked');
select is(pg_temp.meet(14, 1, 470), '01 caught', 'Once');

-- Every tagger in play hears a taunt. One without a reading learns the name only.
select pg_temp.at(24, 1, 399, 60), pg_temp.at(24, 2, 399, 0), pg_temp.move(24, 1, 400, 'taunt', 'laugh');
select is(pg_temp.moves(24, 2, 401) #>> '{clues,0,direction}', 'east', 'The first tagger');
select is(pg_temp.moves(24, 3, 401) #>> '{clues,0,direction}', null, 'The second has no GPS');
select is(pg_temp.moves(24, 3, 401) #>> '{clues,0,sound}', 'laugh', 'But hears it');

-- A game without the rules
select is(scoring_test.sync(20, 1, 365, null, 2) ? 'moves', false, 'No field');
select is(pg_temp.move(20, 1, 365, 'taunt', 'laugh') ->> 'code', 'PHASE_CHANGED', 'No taunt');
select is(pg_temp.meet(20, 1, 370), '01 caught', 'No offer');

-- The public entry
create function pg_temp.call(p_input jsonb) returns jsonb language sql as $$
  select scoring_test.rpc('play_move_v1', clock_test.guest(8, 1), p_input) $$;
create temporary table input on commit drop as select jsonb_build_object('requestId', gen_random_uuid(), 'lobbyId', clock_test.lobby(8), 'move', 'snitch') as v;
grant select on input to public;
set local role postgres;
select is(pg_temp.call(v || patch::jsonb), '{"ok":false,"code":"INVALID_INPUT"}', 'Refuse ' || patch) from input, unnest(array[
  '{"move":"run"}', '{"move":null}', '{"move":"snitch","sound":"laugh"}', '{"move":"taunt"}', '{"move":"taunt","sound":"boo"}',
  '{"move":"taunt","sound":null}', '{"lobbyId":"x"}', '{"requestId":1}', '{"seatId":"x"}']) patch;
select is(pg_temp.call(v), '{"ok":false,"code":"INVALID_INPUT"}', 'Refuse ' || v::text) from unnest(array['null', '[]', '{}', '"snitch"']::jsonb[]) v;
select is(scoring_test.rpc('play_move_v1', clock_test.guest(9, 1), v) ->> 'code', 'NOT_MEMBER', 'Only members') from input;
select is(has_table_privilege('authenticated', 'game.' || t, 'select'), false, 'Players cannot read ' || t) from unnest(array['snitches','taunts','clues']) t;
select is(has_function_privilege('authenticated', p.oid, 'execute'), false, p.proname || ' is private')
  from pg_proc p where p.pronamespace = 'game'::regnamespace and p.proname in ('is_out','other_hiders','expire_offers','leave_clue',
    'play_time_after','has_reading','can_taunt','move_view','normalize_board','play_move','throttle','claim_request','advance');
select is(has_function_privilege('anon', 'api.play_move_v1(jsonb)', 'execute'), false, 'Not without a session');
delete from game.lobbies where id in (clock_test.lobby(2), clock_test.lobby(10));
select is((select count(*) from game.snitches where seat_id = clock_test.seat(2, 1)) + (select count(*) from game.taunts where seat_id = clock_test.seat(10, 1)),
  0::bigint, 'Everything goes with the lobby');
select * from finish();
rollback;
