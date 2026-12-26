begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
\ir fixtures.psql
select no_plan();

-- Player 2 tags in every match. Player 1 leads.
select clock_test.make_match(k, 4) from generate_series(1, 9) k;
select clock_test.make_match(10, 3, '{"roundSeconds":[30,45]}');
select clock_test.make_match(11, 3, '{"roundSeconds":[60]}');
select clock_test.make_match(12, 4, '{"roundSeconds":[60]}');
select clock_test.make_lobby(13, 3);
create function pg_temp.go(k integer, p_seconds numeric) returns boolean language sql
  return game.advance(clock_test.lobby(k), clock_test.at(k, p_seconds));
create function pg_temp.revision(k integer) returns bigint language sql
  return (select revision from game.lobbies where id = clock_test.lobby(k));

-- Everything any player can observe through round one, from a trial that is
-- then undone. Vary who tags, who is secretly out and how well each stream is
-- tracked. The hidden changes land after the fourth sample.
create function pg_temp.observe(k integer, p_times numeric[], p_taggers integer[], p_out integer[],
  p_reason text, p_coverage text) returns jsonb language plpgsql as $$
declare log jsonb := '[]'; t numeric; i integer; step integer := 0;
begin
  -- The engine cannot rewrite assignments, so choose the roles as the owner.
  perform set_config('role', 'none', true);
  update game.assignments set role = case when seat_id = any(select clock_test.seat(k, x) from unnest(p_taggers) x)
    then 'tagger' else 'hider' end where lobby_id = clock_test.lobby(k);
  perform set_config('role', 'homierun_engine', true);
  foreach t in array p_times loop
    step := step + 1;
    log := log || to_jsonb(game.advance(clock_test.lobby(k), clock_test.at(k, t)));
    if step = 4 then
      foreach i in array p_out loop perform clock_test.eliminate(k, i, 1, p_reason); end loop;
      if p_coverage = 'full' then
        perform clock_test.cover_all(k, 1);
      elsif p_coverage = 'gaps' then
        update game.coverage set insufficient = true
          where match_id = (select id from game.matches where lobby_id = clock_test.lobby(k));
      end if;
    end if;
    log := log || to_jsonb(game.settle(clock_test.lobby(k), clock_test.at(k, t)));
    for i in 1..4 loop
      log := log || game.reply(clock_test.lobby(k), clock_test.seat(k, i), clock_test.at(k, t), 'good')
        || game.reply(clock_test.lobby(k), clock_test.seat(k, i), clock_test.at(k, t), 'good', 12);
    end loop;
  end loop;
  raise exception using errcode = 'HR999', message = log::text;
exception when sqlstate 'HR999' then return sqlerrm::jsonb;
end $$;
set local role homierun_engine;

-- Default schedule, just before and exactly at every boundary.
create temporary table boundary(ordinal serial, s numeric, before text, after text) on commit drop;
insert into boundary(s, before, after) values
  (30, 'dispersal 00:00:30', 'active 1 00:05:30'), (330, 'active 1 00:05:30', 'intermission 1 00:06:00'),
  (360, 'intermission 1 00:06:00', 'active 2 00:10:00'), (600, 'active 2 00:10:00', 'intermission 2 00:10:26'),
  (626, 'intermission 2 00:10:26', 'active 3 00:13:26'), (806, 'active 3 00:13:26', 'intermission 3 00:13:48'),
  (828, 'intermission 3 00:13:48', 'active 4 00:15:48'), (948, 'active 4 00:15:48', 'intermission 4 00:16:07'),
  (967, 'intermission 4 00:16:07', 'active 5 00:17:07'), (1027, 'active 5 00:17:07', 'finished 5');
create function pg_temp.walk(k integer) returns setof text language plpgsql as $$
declare b record; hits integer := 0;
begin
  for b in select * from boundary order by ordinal loop
    if (select phase from game.matches where lobby_id = clock_test.lobby(k)) = 'active' then
      perform clock_test.cover_all(k, (select round_index from game.matches where lobby_id = clock_test.lobby(k)));
      perform clock_test.add_evidence(k, (select round_index from game.matches where lobby_id = clock_test.lobby(k)));
    end if;
    return next ok(not pg_temp.go(k, b.s - 0.001) and clock_test.phase(k) = b.before, b.before || ' holds until its deadline');
    return next ok(pg_temp.go(k, b.s) and clock_test.phase(k) = b.after, b.after || ' starts exactly at ' || b.s);
    hits := hits + 1;
    return next ok(clock_test.evidence(k) = 0 and pg_temp.revision(k) = 11 + hits,
      'Transition clears evidence and publishes one revision');
    return next ok(not pg_temp.go(k, b.s) and pg_temp.revision(k) = 11 + hits, 'Repeating it does nothing');
  end loop;
end $$;
select pg_temp.walk(1);
select is(winner, 'hiders', 'Fully tracked hiders win at the final deadline') from game.matches where lobby_id = clock_test.lobby(1);
select ok(not pg_temp.go(1, 99999) and not game.settle(clock_test.lobby(1), clock_test.at(1, 99999)), 'A finished match never changes');

-- Custom [30,45]
select ok(not pg_temp.go(10, 29.999) and pg_temp.go(10, 30), 'Round one opens at 30');
select is(clock_test.phase(10), 'active 1 00:01:00', 'Round one is [30,60)');
select is((select clock_test.phase(10) from pg_temp.go(10, 60)), 'intermission 1 00:01:30', 'Break is [60,90)');
select is((select clock_test.phase(10) from pg_temp.go(10, 90)), 'active 2 00:02:15', 'Round two is [90,135)');
select ok(not pg_temp.go(10, 134.999) and pg_temp.go(10, 135) and clock_test.phase(10) = 'finished 2', 'Finish at 135');

-- Sealed until the reveal, for every pattern of hidden state. Match 2 has five
-- rounds. Match 12 has one, where the reveal and the finish share a deadline.
create temporary table calm on commit drop as
  select k, times, pg_temp.observe(k, times, '{2}', '{}', 'caught', 'none') as log
  from (values (2, '{0,29.999,30,61,200,329.999}'::numeric[]), (12, '{0,29.999,30,45,60,89.999}')) v(k, times);
select is(jsonb_array_length(log), 60, 'Observed every reply in match ' || k) from calm;
select is((select string_agg(distinct r #>> '{snapshot,phase}', ',') from jsonb_array_elements(log) r), 'active,dispersal',
  'Match ' || k || ' was still in round one') from calm;
select ok(log::text !~ 'tagger"|hider|caught|disqualified|outcome|eligible|coverage|insufficient',
  'Nothing names a secret in match ' || k) from calm;
select is(pg_temp.observe(k, times, taggers, out, reason, coverage), log,
  format('Match %s, taggers %s, %s %s, coverage %s: nothing to notice', k, taggers, reason, out, coverage))
  from calm, (values ('{2}'::integer[], '{1}'::integer[], 'caught', 'full'), ('{2}', '{3}', 'disqualified', 'none'),
    ('{2}', '{1,3,4}', 'caught', 'full'), ('{2}', '{1,3,4}', 'disqualified', 'gaps'), ('{2}', '{}', 'caught', 'gaps'),
    ('{1}', '{}', 'caught', 'full'), ('{4}', '{1,2,3}', 'caught', 'none'), ('{1,3}', '{2,4}', 'disqualified', 'full'),
    ('{2,3,4}', '{1}', 'caught', 'gaps')) v(taggers, out, reason, coverage) order by k;
select is((select string_agg(clock_test.phase(k), ', ' order by k) from calm), 'dispersal 00:00:30, dispersal 00:00:30', 'Trials were undone');

-- Reveal in one step at 330 s
select pg_temp.go(3, 30);
select clock_test.eliminate(3, 3, 1);
select pg_temp.go(3, 329.999);
select ok(not v ? 'eligible' and not v -> 'roster' -> 0 ? 'role', 'Sealed at 329.999 s') from clock_test.view(3, 3) v;
select pg_temp.go(3, 330);
select ok(v ->> 'phase' = 'intermission' and v -> 'eligible' = 'false'
  and v #>> '{roster,1,role}' = 'tagger' and v #>> '{roster,2,outcome}' = 'caught' and v #> '{roster,0,outcome}' = 'null',
  'Roles and outcomes appear together at 330 s') from clock_test.view(3, 3) v;
select is(revealed_at, clock_test.at(3, 330), 'Reveal is stamped with the deadline') from game.matches where lobby_id = clock_test.lobby(3);
-- After the reveal, settle as soon as the last hider is out.
select is(game.settle(clock_test.lobby(3), clock_test.at(3, 340)), false, 'Hiders remain');
select clock_test.eliminate(3, 1, 2);
select pg_temp.go(3, 360);
select is(game.settle(clock_test.lobby(3), clock_test.at(3, 400)), false, 'One hider still remains');
select clock_test.eliminate(3, 4, 2, 'disqualified');
select ok(game.settle(clock_test.lobby(3), clock_test.at(3, 400)) and clock_test.phase(3) = 'finished 2'
  and pg_temp.revision(3) = 15, 'Finish early mid-round with one more revision');
select is(expires_at, clock_test.at(3, 400) + interval '24 hours', 'Retention starts at the early finish')
  from game.lobbies where id = clock_test.lobby(3);
select is(game.settle(clock_test.lobby(3), clock_test.at(3, 401)), false, 'Settle once');

-- Everyone out in round one: silent until 330 s, then straight to the result.
select pg_temp.go(4, 30);
select clock_test.eliminate(4, i, 1) from unnest(array[1, 3, 4]) i;
select ok(not game.settle(clock_test.lobby(4), clock_test.at(4, 61)) and not pg_temp.go(4, 329.999)
  and clock_test.phase(4) = 'active 1 00:05:30', 'Never finish before the end of round one');
select ok(pg_temp.go(4, 330) and clock_test.phase(4) = 'finished 1' and pg_temp.revision(4) = 13,
  'Reveal and finish in a single revision');
select is(clock_test.view(4, 2) -> 'result', '{"winner":"taggers"}', 'Taggers win');

-- Single round
select pg_temp.go(11, 30);
select clock_test.cover_all(11, 1);
select ok(not pg_temp.go(11, 89.999) and not clock_test.view(11, 1)::text ~ 'role', 'Single round stays sealed to the end');
select pg_temp.go(11, 90);
select ok(pg_temp.revision(11) = 13 and v ->> 'phase' = 'finished'
  and v #>> '{result,winner}' = 'hiders' and v #>> '{roster,1,role}' = 'tagger', 'One finished snapshot reveals everything')
  from clock_test.view(11, 1) v;
select is(clock_test.phase(11), 'finished 1', 'No intermission in between');
-- The same with every hider out early.
select pg_temp.go(12, 30);
select clock_test.eliminate(12, i, 1) from unnest(array[1, 3, 4]) i;
select ok(not game.settle(clock_test.lobby(12), clock_test.at(12, 45)) and not pg_temp.go(12, 89.999)
  and clock_test.phase(12) = 'active 1 00:01:30', 'A one-round match never finishes early');
select ok(pg_temp.go(12, 90) and clock_test.phase(12) = 'finished 1' and pg_temp.revision(12) = 13
  and clock_test.view(12, 1) #>> '{result,winner}' = 'taggers', 'It finishes on its deadline');

-- Nobody connected. One late call lands exactly where punctual ones would.
select ok(pg_temp.go(5, 700) and clock_test.phase(5) = 'active 3 00:13:26' and pg_temp.revision(5) = 12,
  'Skip five deadlines with no added time');
select is(revealed_at, clock_test.at(5, 330), 'A late reveal keeps its scheduled time') from game.matches where lobby_id = clock_test.lobby(5);
select ok(pg_temp.go(6, 1000000) and clock_test.phase(6) = 'finished 5' and pg_temp.revision(6) = 12, 'Skip the whole match');
select is(clock_test.view(6, 1) -> 'result', '{"winner":"incomplete","reason":"HIDER_COVERAGE"}', 'An abandoned match is incomplete');
select is((select array_agg(distinct decided_at) from game.outcomes where match_id = m.id), array[clock_test.at(6, 1027)],
  'Decide outcomes at the scheduled finish') from game.matches m where lobby_id = clock_test.lobby(6);
select is(expires_at, clock_test.at(6, 1027) + interval '24 hours', 'Late cleanup does not extend retention')
  from game.lobbies where id = clock_test.lobby(6);
-- A gap in one middle round sticks even when later rounds are covered.
select pg_temp.go(7, 30), clock_test.cover_all(7, 1);
select pg_temp.go(7, 360);
select pg_temp.go(7, 626), clock_test.cover_all(7, 3);
select pg_temp.go(7, 828), clock_test.cover_all(7, 4);
select pg_temp.go(7, 967), clock_test.cover_all(7, 5);
select pg_temp.go(7, 1027);
select is(clock_test.view(7, 1) -> 'result', '{"winner":"incomplete","reason":"HIDER_COVERAGE"}', 'A silent round two is never forgiven');
-- Breaks do not count towards a gap.
select pg_temp.go(8, 30), clock_test.cover(8, 1, null, 30), clock_test.cover(8, 1, clock_test.seat(8, 1), 30);
select pg_temp.go(8, 360);
select is((select count(*) from game.coverage c join game.matches m on m.id = c.match_id
  where m.lobby_id = clock_test.lobby(8) and not c.insufficient), 2::bigint, 'A 30 s tail followed by a 30 s break is no gap');

select is(game.advance(clock_test.lobby(13), now() + interval '1 day'), false, 'Waiting lobbies have no clock');
select is(game.advance(gen_random_uuid(), now()), false, 'Unknown lobby');
select is(game.advance(clock_test.lobby(9), null), false, 'No time, no change');
reset role;
select * from finish();
rollback;
