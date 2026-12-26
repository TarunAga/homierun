begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
\ir fixtures.psql
select no_plan();

select clock_test.make_lobby(1, 2);
select clock_test.make_match(k, 3) from generate_series(2, 4) k;
create function pg_temp.purged(k integer) returns boolean language sql as $$
  select l.status = 'cancelled' and l.settings is null and l.invite_digest is null and l.code_digest is null
    and l.expires_at = '2026-01-01T10:07:00Z'::timestamptz + interval '24 hours'
    and not exists (select from game.members where lobby_id = l.id and (participating or ready_version is not null))
    and not exists (select from game.matches m where m.lobby_id = l.id and (m.phase <> 'cancelled'
      or m.center is not null or m.park_outline is not null or m.deadline is not null or m.winner is not null
      or exists (select from game.rounds r where r.match_id = m.id and r.clipped_zone is not null)
      or exists (select from game.coverage c where c.match_id = m.id and c.last_qualified_at is not null)))
    and coalesce(clock_test.evidence(k), 0) = 0
  from game.lobbies l where l.id = clock_test.lobby(k) $$;
-- The whole public projection. Any extra key fails.
create function pg_temp.expected(k integer, p_players integer, p_revision integer) returns jsonb language sql
return jsonb_build_object('lobbyId', clock_test.lobby(k), 'selfSeatId', clock_test.seat(k, 1),
  'leaderSeatId', clock_test.seat(k, 1), 'revision', p_revision, 'phase', 'cancelled', 'deadline', null,
  'roster', (select jsonb_agg(jsonb_build_object('seatId', clock_test.seat(k, i), 'name', 'Player ' || i) order by i)
    from generate_series(1, p_players) i));
set local role homierun_engine;

select game.cancel(clock_test.lobby(1), '2026-01-01T10:07:00Z', 'LEADER');
select ok(pg_temp.purged(1), 'Cancel a waiting lobby and purge it');
select is(clock_test.view(1, 1), pg_temp.expected(1, 2, 11), 'Two players see a plain cancellation');

-- Before the reveal, with hidden outcomes and evidence
update game.rounds set clipped_zone = gis.st_setsrid(gis.st_makeenvelope(0, 0, 1, 1), 4326)
  where match_id = (select id from game.matches where lobby_id = clock_test.lobby(2));
select game.advance(clock_test.lobby(2), clock_test.at(2, 30));
select clock_test.eliminate(2, 3, 1), clock_test.cover_all(2, 1), clock_test.add_evidence(2, 1);
select game.cancel(clock_test.lobby(2), '2026-01-01T10:07:00Z', 'SAFETY');
select ok(pg_temp.purged(2), 'Cancel during round one and purge it');
select is(clock_test.view(2, 1), pg_temp.expected(2, 3, 13), 'Roles stay sealed after an early cancellation');
select ok(revealed_at is null and terminal_reason = 'SAFETY', 'Record why, without a reveal')
  from game.matches where lobby_id = clock_test.lobby(2);

-- After the reveal
select game.advance(clock_test.lobby(3), clock_test.at(3, 400));
select clock_test.add_evidence(3, 2);
select game.cancel(clock_test.lobby(3), '2026-01-01T10:07:00Z', 'SAFETY');
select ok(pg_temp.purged(3), 'Cancel during round two and purge it');
select is(clock_test.view(3, 1), pg_temp.expected(3, 3, 13), 'No winner, roles or zones afterwards');

-- Terminal states are final.
select game.cancel(clock_test.lobby(3), now(), 'AGAIN');
select ok(pg_temp.purged(3) and terminal_reason = 'SAFETY', 'Cancelling again changes nothing')
  from game.matches where lobby_id = clock_test.lobby(3);
select ok(not game.advance(clock_test.lobby(3), now()) and not game.settle(clock_test.lobby(3), now()),
  'A cancelled match has no clock');
select game.advance(clock_test.lobby(4), clock_test.at(4, 5000));
select game.cancel(clock_test.lobby(4), now(), 'LATE');
select is(clock_test.view(4, 1) ->> 'phase', 'finished', 'A finished match keeps its result');
reset role;
select * from finish();
rollback;
