begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
\ir fixtures.psql
select no_plan();

-- An operator cancels a match by its lobby ID, as postgres.
create function pg_temp.cancel(k integer) returns text language sql volatile
  return (select concat_ws(' ', changed, status) from game.cancel_match(clock_test.lobby(k)));
create function pg_temp.ends(k integer) returns timestamptz language sql volatile
  return (select expires_at from game.lobbies where id = clock_test.lobby(k));
select clock_test.make_match(k, 3) from generate_series(1, 6) k;
select clock_test.make_lobby(7, 3);

-- Before the reveal. In 2 a hider is secretly out.
select retention_test.started(k, 60) from generate_series(1, 2) k;
select retention_test.pass('advance', '{3,4,5,6}');
select clock_test.add_evidence(k, 1) from generate_series(1, 2) k;
select clock_test.eliminate(2, 1, 1);
select is(game.live_matches(), 2::bigint, 'Two matches hold slots');
select is(pg_temp.cancel(1), 't cancelled', 'Cancel in round one');
select is(retention_test.status(1), 'cancelled 13 cancelled 1 OPERATOR_CANCELLED', 'One new revision');
select ok(clock_test.evidence(1) = 0 and m.center is null and m.deadline is null and l.settings is null
    and not exists (select from game.rounds where match_id = m.id and clipped_zone is not null)
    and not exists (select from game.members where lobby_id = l.id and participating)
    and l.expires_at between clock_timestamp() + interval '23 hours 59 minutes' and clock_timestamp() + interval '24 hours',
  'It clears positions and the place, and frees the players') from game.lobbies l join game.matches m on m.lobby_id = l.id
  where l.id = clock_test.lobby(1);
select is(game.live_matches(), 1::bigint, 'The slot is free');
select is(pg_temp.cancel(2), 't cancelled', 'Cancel with a hidden elimination');
select is(retention_test.views(2), retention_test.views(1), 'Players see the same thing either way');
select ok(retention_test.views(2) !~ 'tagger|hider|caught|outcome|eligible|OPERATOR', 'It reveals no role, outcome or reason');
select is(pg_temp.cancel(1), 'f cancelled', 'Cancelling again changes nothing');
select is(retention_test.status(1), 'cancelled 13 cancelled 1 OPERATOR_CANCELLED', 'Not even the revision');

-- After the reveal, with one transition still due.
select retention_test.started(3, 331);
select retention_test.pass('advance', '{4,5,6}');
select ok(retention_test.views(3) like '%"role": "tagger"%', 'Roles are public');
select retention_test.started(3, 361);
select is(pg_temp.cancel(3), 't cancelled', 'Cancel in round two');
select is(retention_test.status(3), 'cancelled 14 cancelled 2 OPERATOR_CANCELLED', 'The due round came first');

-- Results stand, whether or not anyone had noticed the end.
select retention_test.started(k, 1028) from generate_series(4, 5) k;
select retention_test.pass('advance', '{5,6}');
create temporary table result on commit drop as select retention_test.status(4) as was, pg_temp.ends(4) as ends;
select is(pg_temp.cancel(4), 'f finished', 'A finished match is left alone');
select ok(retention_test.status(4) = was and pg_temp.ends(4) = ends, 'Its result and expiry stay') from result;
select is(pg_temp.cancel(5), 'f finished', 'So is one that is over but not yet swept');
select is(retention_test.status(5), 'finished 12 finished 5 incomplete HIDER_COVERAGE', 'It finishes normally');

-- Before round one, a lobby without a match, and IDs that do not exist.
select retention_test.started(6, 10);
select is(pg_temp.cancel(6), 't cancelled', 'Cancel during dispersal');
select is(pg_temp.cancel(7), 'f waiting', 'A waiting lobby is left alone');
select is(retention_test.status(7), 'waiting 10', 'Its revision stays');
select is(pg_temp.cancel(99), 'f unknown', 'An unknown ID');
select is((select status from game.cancel_match(null)), 'unknown', 'No ID');
set constraints all immediate;
select * from finish();
rollback;
