begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
\ir fixtures.psql
select no_plan();

-- Four equal matches. The sweep handles 1 and 3. Matches 2 and 4 get what a
-- player's request does. In 3 and 4 every hider is secretly out in round one.
select clock_test.make_match(k, 3) from generate_series(1, 4) k;
create temporary table moment(s numeric, phase text) on commit drop;
insert into moment values (10, 'dispersal'), (31, 'active'), (329, 'active'), (331, 'intermission'),
  (361, 'active'), (2000, 'finished');
create function pg_temp.compare() returns setof text language plpgsql as $$
declare m record; ts timestamptz;
begin
  for m in select * from moment order by s loop
    ts := clock_timestamp();
    perform retention_test.started(k, m.s, ts) from generate_series(1, 4) k;
    perform retention_test.pass('advance', '{2,4}');
    perform game.advance(clock_test.lobby(k), clock_timestamp()) from unnest(array[2, 4]) k;
    return next ok(retention_test.views(1) = retention_test.views(2) and retention_test.status(1) = retention_test.status(2)
      and retention_test.views(3) = retention_test.views(4) and retention_test.status(3) = retention_test.status(4),
      'A sweep at ' || m.s || ' s leaves what a request would');
    return next is(split_part(retention_test.status(1), ' ', 3), m.phase, 'Phase at ' || m.s || ' s');
    if m.s < 330 then
      return next is(retention_test.views(3), retention_test.views(1), 'Nothing shows that round one is decided at ' || m.s || ' s');
      return next ok(retention_test.views(1) !~ 'tagger"|hider|caught|outcome|eligible', 'Sealed at ' || m.s || ' s');
    end if;
    if m.s = 31 then
      perform clock_test.eliminate(k, i, 1) from unnest(array[3, 4]) k, unnest(array[1, 3]) i;
      perform clock_test.add_evidence(k, 1) from generate_series(1, 4) k;
    elsif m.s = 331 then
      return next is(retention_test.status(3), 'finished 13 finished 1 taggers', 'The reveal and an early result arrive together');
      return next ok(retention_test.views(1) like '%"role": "tagger"%', 'Roles appear after the deadline');
      return next is(clock_test.evidence(1) + clock_test.evidence(3), 0::bigint, 'The transition removes positions');
    end if;
    return next is(retention_test.pass('advance'), '', 'Sweeping again finds nothing to do');
  end loop;
end $$;
select pg_temp.compare();
-- Match 1 missed every tick from 361 s to 2000 s.
select is(retention_test.status(1), 'finished 15 finished 5 incomplete HIDER_COVERAGE', 'Missed boundaries give one new revision');
select is(l.expires_at, m.anchor_at + interval '1027 seconds 24 hours', 'A late sweep adds no time')
  from game.lobbies l join game.matches m on m.lobby_id = l.id where l.id = clock_test.lobby(1);

-- A fully abandoned match, first noticed long after it ended.
select clock_test.make_match(5, 3);
select retention_test.started(5, 5000);
select is(retention_test.pass('advance'), '5', 'Pick up an abandoned match');
select is(retention_test.status(5), 'finished 12 finished 5 incomplete HIDER_COVERAGE', 'It ends without any client');

-- The oldest lobby is broken. It has lost its rounds, so advancing it fails.
select clock_test.make_match(k, 3) from generate_series(6, 8) k;
select retention_test.started(6, 200), retention_test.started(7, 300), retention_test.started(8, 320);
delete from game.rounds where match_id = (select id from game.matches where lobby_id = clock_test.lobby(8));
create temporary table broken on commit drop as select l::text as l, m::text as m
  from game.lobbies l join game.matches m on m.lobby_id = l.id where l.id = clock_test.lobby(8);
select is(retention_test.pass('advance'), '8! 7 6', 'The oldest lobby fails and the others still advance');
select is(retention_test.status(6) || ', ' || retention_test.status(7), 'playing 12 active 1, playing 12 active 1', 'The others are current');
select ok(broken.l = l::text and broken.m = m::text, 'The failure is undone')
  from broken, game.lobbies l join game.matches m on m.lobby_id = l.id where l.id = clock_test.lobby(8);
select is(retention_test.pass('advance'), '8!', 'The next run tries it once more and moves on');

-- Waiting lobbies close on time and not before.
select clock_test.make_lobby(k, 3) from generate_series(9, 11) k;
update game.lobbies set expires_at = clock_timestamp() + interval '5 seconds' where id = clock_test.lobby(9);
update game.lobbies set expires_at = clock_timestamp() - interval '1 millisecond' where id = clock_test.lobby(10);
update game.lobbies set expires_at = clock_timestamp() - interval '3 hours' where id = clock_test.lobby(11);
select is(retention_test.pass('expire'), '11 10', 'Only expired waiting lobbies close');
select is(retention_test.status(9), 'waiting 10', 'An active one stays');
select ok(l.status = 'cancelled' and l.revision = 11 and l.settings is null and l.invite_digest is null and l.code_digest is null
    and l.expires_at between clock_timestamp() + interval '23 hours 59 minutes' and clock_timestamp() + interval '24 hours'
    and not exists (select from game.members where lobby_id = l.id and participating)
    and not exists (select from game.revoked_invites where lobby_id = l.id), 'Closing clears the place and the invite, and frees the guests')
  from game.lobbies l where l.id = clock_test.lobby(10);
select is(retention_test.pass('expire'), '', 'Closing twice does nothing');
select is(retention_test.pass('advance', '{8}'), '', 'A waiting lobby is never advanced');
select * from finish();
rollback;
