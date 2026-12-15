begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select no_plan();

-- Fixed values exercise database constraints without any production clock override.
insert into auth.users(id,is_anonymous)
  select ('00000000-0000-4000-8000-00000000000'||i)::uuid,true from generate_series(1,3) i;
set local role homierun_engine;
insert into game.guest_activity(guest_id)
  select ('00000000-0000-4000-8000-00000000000'||i)::uuid from generate_series(1,3) i;
insert into game.lobbies(id,leader_seat_id,settings)
  select ('10000000-0000-4000-8000-00000000000'||i)::uuid,
         ('20000000-0000-4000-8000-00000000000'||i)::uuid,'{}' from generate_series(1,2) i;
insert into game.members(lobby_id,seat_id,guest_id,nickname)
  select ('10000000-0000-4000-8000-00000000000'||least(i,2))::uuid,
         ('20000000-0000-4000-8000-00000000000'||i)::uuid,
         ('00000000-0000-4000-8000-00000000000'||i)::uuid,'Guest '||i from generate_series(1,3) i;
select throws_ok($$insert into game.members(lobby_id,guest_id,nickname)
  values ('10000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000002','Two')$$,
  '23505',null,'One unfinished lobby per guest');
insert into game.matches(id,lobby_id,ruleset_version,center,anchor_at,phase,deadline)
  values ('30000000-0000-4000-8000-000000000002','10000000-0000-4000-8000-000000000002',
    'v1',gis.st_point(12,34,4326)::gis.geography,'2026-01-01 00:00Z','dispersal','2026-01-01 00:00:30Z');
select ok(gis.st_dwithin(center,gis.st_point(12,34,4326)::gis.geography,0),'PostGIS geography is usable')
 from game.matches;
insert into game.rounds(match_id,round_index,starts_at,ends_at,radius_m,break_seconds)
 values
  ('30000000-0000-4000-8000-000000000002',1,'2026-01-01 00:00:30Z','2026-01-01 00:01Z',200,30),
  ('30000000-0000-4000-8000-000000000002',2,'2026-01-01 00:01:30Z','2026-01-01 00:02:15Z',170,0);
set constraints all immediate;
select throws_ok($$insert into game.rounds(match_id,round_index,starts_at,ends_at,radius_m,break_seconds)
 values ('30000000-0000-4000-8000-000000000002',3,'2026-01-01 00:02:20Z','2026-01-01 00:03Z',175,0)$$,
 '23514','Invalid round sequence','Reject a discontinuous or expanding schedule');
select throws_ok($$insert into game.assignments(match_id,lobby_id,seat_id,role) values
 ('30000000-0000-4000-8000-000000000002','10000000-0000-4000-8000-000000000001',
  '20000000-0000-4000-8000-000000000001','tagger')$$,'23503',null,'Cannot assign a seat from another lobby');
insert into game.assignments(match_id,lobby_id,seat_id,role)
 select m.id,m.lobby_id,s.seat_id,case when s.nickname='Guest 2'
  then 'tagger' else 'hider' end
 from game.matches m join game.members s using(lobby_id);
insert into game.outcomes(match_id,seat_id,round_index,reason,decided_at,tagger_seat_id)
 values ('30000000-0000-4000-8000-000000000002','20000000-0000-4000-8000-000000000003',1,'caught',
  '2026-01-01 00:00:50Z','20000000-0000-4000-8000-000000000002');
select throws_ok($$insert into game.outcomes select * from game.outcomes$$,
 '23505',null,'At most one terminal outcome per match seat');
insert into game.coverage(match_id) select id from game.matches;
select throws_ok($$insert into game.coverage(match_id) select id from game.matches$$,
 '23505',null,'One combined tagger stream per match');
set constraints all deferred;
delete from game.lobbies where id='10000000-0000-4000-8000-000000000002';
set constraints all immediate;
select is_empty('select * from game.outcomes','Parent purge removes retained match data');
reset role;
select * from finish();
rollback;
