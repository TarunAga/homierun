begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
\ir fixtures.psql
select no_plan();

-- Positions and evidence. Match 1 is live. Seat 1 is just fresh, 2 just stale.
select clock_test.make_match(k, 3) from generate_series(1, 3) k;
select retention_test.started(k, 100) from generate_series(1, 3) k;
select retention_test.pass('advance');
select clock_test.add_evidence(1, 1);
update game.latest_fixes set captured_at = clock_timestamp() - case seat_id
  when clock_test.seat(1, 1) then interval '9 seconds' when clock_test.seat(1, 2) then interval '10.001 seconds' else interval '2 hours' end;
update game.pair_evidence set expires_at = clock_timestamp() + case hider_seat_id
  when clock_test.seat(1, 1) then interval '1 second' else interval '-1 millisecond' end;
update game.exit_evidence set expires_at = clock_timestamp() + case seat_id
  when clock_test.seat(1, 1) then interval '1 second' else interval '-1 millisecond' end;
create function pg_temp.words() returns text language sql volatile return (select string_agg(
  game.tracking(clock_test.lobby(1), clock_test.seat(1, i), clock_timestamp()), ' ' order by i) from generate_series(1, 3) i);
create temporary table before on commit drop as select pg_temp.words() as words, retention_test.views(1) as views;
select is(words, 'good stale stale', 'Tracking before the purge') from before;
create function pg_temp.purge() returns text language sql volatile
  return (select string_agg(v, ' ' order by v) from regexp_split_to_table(retention_test.pass('positions'), ' ') v);
select is(pg_temp.purge(), '1 2 3', 'Visit every match in a round, whatever it holds');
select is((select string_agg(right(seat_id::text, 1), ' ') from game.latest_fixes), '1', 'Keep a position for 10 seconds, then drop it');
select is((select string_agg(right(hider_seat_id::text, 1), ' ') from game.pair_evidence), '1', 'Drop expired catch evidence only');
select is((select string_agg(right(seat_id::text, 1), ' ') from game.exit_evidence), '1', 'Drop expired exit evidence only');
select ok(pg_temp.words() = words and retention_test.views(1) = views, 'No player can tell that the purge ran') from before;
create temporary table kept on commit drop as select retention_test.dump() as rows;
select is(pg_temp.purge(), '1 2 3', 'Repeat it');
select is(retention_test.dump(), rows, 'Repeating it changes nothing') from kept;
-- Outside a round each kind of leftover is enough to be visited.
update game.matches set phase = 'intermission';
delete from game.latest_fixes; delete from game.pair_evidence; delete from game.exit_evidence;
select is(pg_temp.purge(), '', 'Nothing to visit during a break');
select clock_test.add_evidence(k, 1) from generate_series(1, 3) k;
update game.latest_fixes set captured_at = clock_timestamp() - interval '11 seconds' where seat_id = clock_test.seat(1, 1);
update game.pair_evidence set expires_at = clock_timestamp() + interval '9 seconds';
update game.pair_evidence set expires_at = now() - interval '1 second' where hider_seat_id = clock_test.seat(2, 1);
update game.exit_evidence set expires_at = clock_timestamp() + interval '9 seconds';
update game.exit_evidence set expires_at = now() - interval '1 second' where seat_id = clock_test.seat(3, 1);
select is(clock_test.evidence(1) + clock_test.evidence(2) + clock_test.evidence(3), 21::bigint, 'Three positions, two pairs and two exits each');
select is(pg_temp.purge(), '1 2 3', 'Any expired kind is found');
select is(clock_test.evidence(1) + clock_test.evidence(2) + clock_test.evidence(3), 18::bigint, 'One row each');

-- Fix IDs, retry receipts and throttles, on both sides and in batches.
insert into game.seen_fixes(lobby_id, seat_id, fix_id, expires_at) select clock_test.lobby(1), clock_test.seat(1, 1), gen_random_uuid(),
  clock_timestamp() + s * interval '1 second' from unnest(array[-60, -1, -0.001, 5, 60]) s;
insert into game.request_keys(guest_id, operation, request_id, command_digest, expires_at)
  select clock_test.guest(1, 1), 'stop_tracking_v1', gen_random_uuid(), '\x01', clock_timestamp() + s * interval '1 second'
  from unnest(array[-86400, -60, -1, -0.001, 5, 86400]) s;
insert into game.rate_buckets(guest_id, operation, resets_at, hits)
  select clock_test.guest(1, 1), 'probe ' || s, clock_timestamp() + s * interval '1 second', 1 from unnest(array[-1, -0.001, 5]) s;
create function pg_temp.kept() returns text language sql volatile return concat_ws(' ', (select count(*) from game.seen_fixes),
  (select count(*) from game.request_keys), (select count(*) from game.rate_buckets));
select is(retention_test.as_jobs('select game.purge_rows(2)'), '(6,t)', 'A batch is bounded for each kind');
select is(pg_temp.kept(), '3 4 1', 'At most two rows of each kind went');
select is((select count(*) from game.request_keys where expires_at < clock_timestamp() - interval '30 seconds'), 0::bigint, 'Oldest first');
select is(retention_test.as_jobs('select game.purge_rows(3)'), '(3,f)', 'The rest follows');
select is(pg_temp.kept(), '2 2 1', 'Unexpired rows of every kind stay');
select is(retention_test.as_jobs('select game.purge_rows(3)'), '(0,f)', 'Then there is nothing left');
-- A full batch of any one kind asks for another.
insert into game.seen_fixes(lobby_id, seat_id, fix_id, expires_at) select clock_test.lobby(1), clock_test.seat(1, 1), gen_random_uuid(), now()
  from generate_series(1, 2);
select is(retention_test.as_jobs('select game.purge_rows(2)'), '(2,t)', 'More fix IDs may follow');
insert into game.request_keys(guest_id, operation, request_id, command_digest, expires_at)
  select clock_test.guest(1, 1), 'stop_tracking_v1', gen_random_uuid(), '\x01', now() from generate_series(1, 2);
select is(retention_test.as_jobs('select game.purge_rows(2)'), '(2,t)', 'More receipts may follow');
insert into game.rate_buckets select clock_test.guest(1, 1), 'probe ' || i, now(), 1 from generate_series(10, 11) i;
select is(retention_test.as_jobs('select game.purge_rows(2)'), '(2,t)', 'More throttles may follow');
select ok(not exists (select from game.seen_fixes where expires_at < clock_timestamp()) and not exists (
  select from game.request_keys where expires_at < clock_timestamp()), 'Nothing expired survives');

-- A match in a recognisable place, with an outline, ends unattended.
select clock_test.make_match(10, 3, '{"center":{"lat":12.345678,"lng":23.456789},"parkOutline":{"type":"Polygon",
  "coordinates":[[[23.455789,12.335678],[23.466789,12.335678],[23.466789,12.355678],[23.455789,12.355678],[23.455789,12.335678]]]}}');
update game.matches set center = gis.st_point(23.456789, 12.345678, 4326)::gis.geography where lobby_id = clock_test.lobby(10);
select retention_test.started(10, 60);
select retention_test.pass('advance');
select clock_test.add_evidence(10, 1);
update game.latest_fixes set position = gis.st_point(23.456789, 12.345678, 4326)::gis.geography where seat_id = clock_test.seat(10, 1);
-- As text in settings, and as the bytes of the longitude in a geometry.
create function pg_temp.place() returns bigint language sql volatile return (select count(*) from regexp_matches(retention_test.dump(),
  '12\.3[345]5678|23\.4[56]\d789|' || upper(encode((select string_agg(substring(float8send(23.456789) from 9 - i for 1), '' order by i)
    from generate_series(1, 8) i), 'hex')), 'g'));
select cmp_ok(pg_temp.place(), '>=', 4::bigint, 'The place is stored while the match runs');
select ok(count(clipped_zone) = 5, 'So are the clipped zones') from game.rounds
  where match_id = (select id from game.matches where lobby_id = clock_test.lobby(10));
select retention_test.started(10, 1028);
select is(retention_test.pass('advance'), '10', 'The sweep ends it');
select is(pg_temp.place(), 0::bigint, 'No copy of the place is left');
select ok(m.center is null and m.park_outline is null and l.settings is null and clock_test.evidence(10) = 0
    and not exists (select from game.rounds where match_id = m.id and clipped_zone is not null), 'Every location column is empty')
  from game.matches m join game.lobbies l on l.id = m.lobby_id where l.id = clock_test.lobby(10);

-- Results. Kept for 24 hours after the end, then gone with every trace.
insert into game.request_keys(guest_id, operation, request_id, command_digest, lobby_id, expires_at) values
  (clock_test.guest(10, 1), 'start_match_v1', gen_random_uuid(), '\x01', clock_test.lobby(10), clock_timestamp() + interval '1 hour');
select is(retention_test.pass('delete'), '', 'Fresh results stay');
update game.lobbies set expires_at = clock_timestamp() + interval '5 seconds' where id = clock_test.lobby(10);
select is(retention_test.pass('delete'), '', 'Results stay until the last moment');
select ok(clock_test.view(10, 1) ? 'result', 'They can still be read');
select ok(position(clock_test.lobby(10)::text in retention_test.dump()) > 0 and position(clock_test.seat(10, 1)::text in retention_test.dump()) > 0,
  'Rows refer to the lobby');
-- A finished lobby whose deletion fails only at commit, one cancelled, one running and one waiting.
select clock_test.make_match(k, 3) from generate_series(11, 12) k;
select clock_test.make_lobby(13, 3);
select game.cancel(clock_test.lobby(k), clock_timestamp(), 'PROBE') from generate_series(11, 12) k;
create function pg_temp.refuse() returns trigger language plpgsql as $$ begin raise exception 'synthetic failure'; end $$;
create constraint trigger refuse after delete on game.lobbies deferrable initially deferred for each row
  when (old.id = '10000000-0000-4000-8000-000000000011') execute function pg_temp.refuse();
update game.lobbies set expires_at = clock_timestamp() - right(id::text, 2)::integer * interval '-1 millisecond' - interval '1 second'
  where id in (select clock_test.lobby(k) from unnest(array[1, 10, 11, 12, 13]) k);
update game.lobbies set expires_at = expires_at - interval '1 hour' where id = clock_test.lobby(11);
select is(retention_test.pass('delete'), '11! 10 12', 'A failure does not block the others. Running and waiting lobbies stay');
select ok(position(clock_test.lobby(10)::text in retention_test.dump()) = 0 and position(clock_test.seat(10, 1)::text in retention_test.dump()) = 0,
  'No row refers to the deleted lobby');
select is((select count(*) from game.guest_activity where guest_id = clock_test.guest(10, 1)), 1::bigint, 'The guest is still welcome');
select is((select count(*) from game.request_keys where guest_id = clock_test.guest(10, 1) and lobby_id is null), 1::bigint, 'Their receipt just loses its lobby');
select is((select string_agg(right(id::text, 2), ' ' order by id) from game.lobbies), '01 02 03 11 13', 'The rest are untouched');
set constraints all immediate;
select * from finish();
rollback;
