begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
\ir fixtures.psql
select no_plan();

-- One match per case. Player 2 tags, players 1 and 3 hide. One 60 s round.
select clock_test.make_match(k, 3, '{"roundSeconds":[60]}') from generate_series(1, 12) k;
select clock_test.make_match(20, 3, '{"roundSeconds":[60,60]}');
create function pg_temp.flag(k integer, p_seat uuid) returns boolean language sql as $$
  select insufficient from game.coverage c join game.matches m on m.id = c.match_id
  where m.lobby_id = clock_test.lobby(k) and c.seat_id is not distinct from p_seat $$;
create function pg_temp.close(k integer, p_round integer) returns void language sql as $$
  select game.close_coverage(m.id, p_round, r.ends_at) from game.matches m join game.rounds r on r.match_id = m.id
  where m.lobby_id = clock_test.lobby(k) and r.round_index = p_round $$;
-- Close round one and score it at its end.
create function pg_temp.finish_match(k integer) returns void language sql as $$
  update game.matches set phase = 'active', round_index = 1 where lobby_id = clock_test.lobby(k);
  select pg_temp.close(k, 1);
  select game.clock_finish(id, clock_test.at(k, 90)) from game.matches where lobby_id = clock_test.lobby(k) $$;
create function pg_temp.result(k integer) returns text language sql as $$
  select concat_ws(' ', m.winner, m.terminal_reason, (select string_agg(coalesce(o.reason, '-'), ',' order by a.seat_id)
    from game.assignments a left join game.outcomes o using (match_id, seat_id) where a.match_id = m.id))
  from game.matches m where m.lobby_id = clock_test.lobby(k) $$;
set local role homierun_engine;

-- Coverage tails: 30 s passes and anything longer fails.
select clock_test.cover(1, 1, clock_test.seat(1, 1), 30);
select clock_test.cover(1, 1, clock_test.seat(1, 2), 30.001);
select clock_test.cover(1, 1, clock_test.seat(1, 3), 31);
select clock_test.cover(1, 1, null, 30);
select pg_temp.close(1, 1);
select is(pg_temp.flag(1, clock_test.seat(1, 1)), false, 'A 30 s tail is sufficient');
select is(pg_temp.flag(1, clock_test.seat(1, 2)), true, 'A tail just over 30 s is not');
select is(pg_temp.flag(1, clock_test.seat(1, 3)), true, 'A 31 s tail is not');
select is(pg_temp.flag(1, null), false, 'The combined tagger stream uses the same limit');
select clock_test.cover_all(1, 1);
select pg_temp.close(1, 1);
select is(pg_temp.flag(1, clock_test.seat(1, 3)), true, 'A gap is permanent');
select is(pg_temp.flag(1, clock_test.seat(1, 1)), false, 'Closing twice changes nothing');

select pg_temp.close(2, 1);
select ok(pg_temp.flag(2, clock_test.seat(2, 1)) and pg_temp.flag(2, null), 'A round without fixes is insufficient for everyone');
select clock_test.cover(3, 1, null, 0);
select pg_temp.close(3, 1);
select ok(pg_temp.flag(3, clock_test.seat(3, 1)) and not pg_temp.flag(3, null), 'Streams are judged separately');
-- Round two is 60 s long. A receipt from round one cannot vouch for it.
select clock_test.cover_all(20, 1);
select pg_temp.close(20, 2);
select ok(pg_temp.flag(20, clock_test.seat(20, 1)), 'A receipt from an earlier round cannot cover this one');

-- Results
select clock_test.cover_all(4, 1);
select pg_temp.finish_match(4);
select is(pg_temp.result(4), 'hiders survived,-,survived', 'Tracked hiders survive and win');
select clock_test.cover_all(5, 1);
select clock_test.cover(5, 1, clock_test.seat(5, 3), 31);
select pg_temp.finish_match(5);
select is(pg_temp.result(5), 'hiders survived,-,unverified', 'One verified survivor is enough');
select clock_test.cover_all(6, 1);
select clock_test.eliminate(6, 1, 1);
select pg_temp.finish_match(6);
select is(pg_temp.result(6), 'hiders caught,-,survived', 'A survivor outweighs a caught teammate');
select clock_test.cover_all(7, 1);
select clock_test.eliminate(7, 1, 1);
select clock_test.eliminate(7, 3, 1, 'disqualified');
select pg_temp.finish_match(7);
select is(pg_temp.result(7), 'taggers caught,-,disqualified', 'Taggers win once every hider is out');
select clock_test.eliminate(8, 1, 1);
select clock_test.eliminate(8, 3, 1, 'disqualified');
select pg_temp.finish_match(8);
select is(pg_temp.result(8), 'taggers caught,-,disqualified', 'Elimination beats every tracking gap');
select clock_test.cover(9, 1, null, 3);
select clock_test.eliminate(9, 1, 1);
select pg_temp.finish_match(9);
select is(pg_temp.result(9), 'incomplete HIDER_COVERAGE caught,-,unverified', 'An unverified hider leaves no winner');
select clock_test.cover_all(10, 1);
select clock_test.cover(10, 1, null, 31);
select pg_temp.finish_match(10);
select is(pg_temp.result(10), 'incomplete TAGGER_COVERAGE survived,-,survived', 'Survival is void after a total tagger outage');
select pg_temp.finish_match(11);
select is(pg_temp.result(11), 'incomplete HIDER_COVERAGE unverified,-,unverified',
  'With nobody tracked no hider would win, so hider coverage is the reason');
select is(clock_test.view(11, 1) -> 'result', '{"winner":"incomplete","reason":"HIDER_COVERAGE"}', 'Publish the reason');
select is(clock_test.view(7, 1) -> 'result', '{"winner":"taggers"}', 'A win carries no reason');

-- Terminal retention
select clock_test.add_evidence(12, 1);
select clock_test.cover_all(12, 1);
update game.rounds set clipped_zone = gis.st_setsrid(gis.st_makeenvelope(0, 0, 1, 1), 4326)
  where match_id = (select id from game.matches where lobby_id = clock_test.lobby(12));
select pg_temp.finish_match(12);
select ok(l.settings is null and l.invite_digest is null and l.code_digest is null and l.status = 'finished'
  and m.center is null and m.park_outline is null and m.deadline is null
  and not exists (select from game.rounds r where r.match_id = m.id and r.clipped_zone is not null)
  and not exists (select from game.coverage c where c.match_id = m.id and c.last_qualified_at is not null)
  and clock_test.evidence(12) = 0, 'Results keep no geometry, settings, positions or evidence')
  from game.lobbies l join game.matches m on m.lobby_id = l.id where l.id = clock_test.lobby(12);
select is(expires_at, clock_test.at(12, 90) + interval '24 hours', 'Results expire a day after the finish')
  from game.lobbies where id = clock_test.lobby(12);
select ok(not exists (select from game.members where lobby_id = clock_test.lobby(12) and participating),
  'Everyone is free to join another lobby');
select is((select array_agg(k order by k) from jsonb_object_keys(clock_test.view(12, 2)) k),
  array['deadline','leaderSeatId','lobbyId','matchId','phase','result','revision','roster','selfSeatId'],
  'Finished snapshots omit settings and zones');
select is(game.reply(clock_test.lobby(12), clock_test.seat(12, 1), now(), 'good') -> 'tracking', 'null'::jsonb,
  'Tracking stops applying at the finish');
reset role;
select * from finish();
rollback;
