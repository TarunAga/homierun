begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select no_plan();

-- Build synthetic parks from metres east and north of a chosen centre.
create function pg_temp.park(p_center jsonb, variadic p_metres float8[]) returns jsonb language sql as $$
  with corners as (
    select i, game.from_local(gis.st_point(p_metres[2 * i - 1], p_metres[2 * i]), p_center) as at
    from generate_series(1, array_length(p_metres, 1) / 2) i)
  select jsonb_build_object('type', 'Polygon', 'coordinates', jsonb_build_array(
    jsonb_agg(jsonb_build_array(gis.st_x(at), gis.st_y(at)) order by i)
      || jsonb_agg(jsonb_build_array(gis.st_x(at), gis.st_y(at))) filter (where i = 1))) from corners $$;
create function pg_temp.square(p_center jsonb, p_half float8) returns jsonb language sql as
  $$ select pg_temp.park(p_center, -p_half, -p_half, p_half, -p_half, p_half, p_half, -p_half, p_half) $$;
create function pg_temp.game(p_patch jsonb default '{}') returns jsonb language sql as $$
  select '{"center":{"lat":0,"lng":0},"startRadiusM":200,"shrinkPct":15,"catchM":25,"taggerCount":1,
    "roundSeconds":[300,240,180,120,60]}'::jsonb || p_patch $$;
create function pg_temp.rounds(p_park jsonb, p_patch jsonb default '{}') returns bigint language sql as
  $$ select count(*) from game.zone_schedule(pg_temp.game(jsonb_build_object('parkOutline', p_park) || p_patch)) $$;
create temporary table origin on commit drop as select '{"lat":0,"lng":0}'::jsonb as at;

-- Circles
select results_eq($$select * from game.zone_schedule(pg_temp.game())$$, $$values
  (1, 200.000, null::gis.geometry, 30, 30, 30, 330), (2, 170.000, null, 26, 26, 360, 600),
  (3, 144.500, null, 22, 22, 626, 806), (4, 122.825, null, 19, 19, 828, 948),
  (5, 104.401, null, 0, 0, 967, 1027)$$, 'A circle has no clipped zone');
select is_empty($$select * from game.zone_schedule(pg_temp.game('{"startRadiusM":3001}'))$$, 'No rows above 3,000 m');
select is_empty($$select * from game.zone_schedule(pg_temp.game('{"breakSeconds":[29,null,null,null]}'))$$,
  'No rows for a short break');
select is_empty('select * from game.zone_schedule(null)', 'No rows without settings');

-- A square park, in ordinary and awkward places
create temporary table places on commit drop as select label, jsonb_build_object('lat', lat, 'lng', lng) as at
  from (values ('the equator', 0, 0), ('78 degrees north', 78.2, 15.6), ('the antimeridian', -16.8, 180),
    ('a centre just west of it', 65, 179.9999), ('the north pole', 90, 0),
    ('beside the south pole', -89.9995, 40)) as t(label, lat, lng);
create temporary table zones on commit drop as
  select p.label, p.at, z.round_index, z.radius_m, z.clipped_zone, game.to_local(z.clipped_zone, p.at) as flat
  from places p cross join lateral game.zone_schedule(pg_temp.game(jsonb_build_object(
    'center', p.at, 'parkOutline', pg_temp.square(p.at, 150)))) z;
select is(count(*), 5::bigint, 'Five zones at ' || label) from zones group by label;
select ok(bool_and(gis.st_geometrytype(clipped_zone) = 'ST_Polygon' and gis.st_srid(clipped_zone) = 4326
  and gis.st_nrings(clipped_zone) = 1 and gis.st_xmin(clipped_zone) >= -180 and gis.st_xmax(clipped_zone) <= 180),
  'Each zone is one WGS84 ring at ' || label) from zones group by label;
select ok(bool_and(gis.st_maxdistance(flat, gis.st_point(0, 0)) <= radius_m + 0.001
  and gis.st_xmax(flat) <= 150.001 and gis.st_ymin(flat) >= -150.001), 'Stay inside the circle and park at ' || label)
  from zones group by label;
-- A 200 m disk minus the four caps beyond 150 m, then a full circle later on.
select ok(abs(gis.st_area(flat) - (pi() * 40000 - 4 * (40000 * acos(0.75) - 150 * sqrt(40000 - 22500)))) < 30,
  'Round one has the expected area at ' || label) from zones where round_index = 1;
select ok(abs(gis.st_area(clipped_zone::gis.geography) - gis.st_area(flat)) < 1,
  'The published ring encloses the same ground at ' || label) from zones;
select results_eq($$select label, (select count(*) from generate_series(1, 4) i where areas[i] > areas[i + 1])
  from (select label, array_agg(gis.st_area(flat) order by round_index) as areas from zones group by label) a order by label$$,
  $$select label, 4::bigint from places order by label$$, 'Every area strictly decreases');
select ok(abs(game.perimeter_margin(pg_temp.game(jsonb_build_object('center', at,
    'parkOutline', pg_temp.square(at, 150))), gis.st_y(p), gis.st_x(p)) - margin) < 0.01, 'Edge distance ' || margin || ' m at ' || label)
  from places cross join (values (140, 10), (150.5, -0.5), (-100, 50)) as t(east, margin)
  cross join lateral (select game.from_local(gis.st_point(east, 0), at) as p) as probe;
select is(game.perimeter_margin(pg_temp.game(), 0, 0), null, 'No edge distance for a circle');

-- Accepted shapes at the edge of the rules
select is(pg_temp.rounds(pg_temp.square(at, 50), '{"roundSeconds":[60]}'), 1::bigint, 'Room for exactly the 50 m disk') from origin;
select is(pg_temp.rounds(pg_temp.square(at, 60), '{"roundSeconds":[60],"catchM":30}'), 1::bigint, 'Room for twice the catch distance') from origin;
select is(pg_temp.rounds(pg_temp.square(at, 100), '{"roundSeconds":[60]}'), 1::bigint, 'A single round may enclose the park') from origin;
select is(pg_temp.rounds(pg_temp.square(at, 135), '{"roundSeconds":[60,60]}'), 2::bigint,
  'Only the first circle encloses the park') from origin;
select is(pg_temp.rounds(pg_temp.park(at, -5000, -900, 7000, -2000, 7000, 7000, -7000, 1500), '{"startRadiusM":3000}'),
  5::bigint, 'Clip a 3 km circle') from origin;
select is(pg_temp.rounds(pg_temp.square(at, 7050)), 5::bigint, 'Corners just inside 10 km') from origin;

-- Rejected shapes
select is(pg_temp.rounds(shape, patch::jsonb), 0::bigint, 'Reject ' || label) from origin
cross join lateral (values
  (pg_temp.square(at, 49.9), '{"roundSeconds":[60]}', 'a park narrower than 50 m around the centre'),
  (pg_temp.square(at, 59), '{"roundSeconds":[60],"catchM":30}', 'less than twice the catch distance'),
  (pg_temp.square(at, 100), '{"roundSeconds":[60,60]}', 'an unchanged area when both circles enclose the park'),
  (pg_temp.park(at, -100, -100, 100, 100, 100, -100, -100, 100), '{}', 'a self-intersection'),
  (pg_temp.park(at, -100, -100, 100, -100, 100, 100, 0, -100, -100, 100), '{}', 'a ring touching its own edge'),
  (pg_temp.park(at, -100, 0, 0, 0, 100, 0), '{}', 'a line'),
  (pg_temp.park(at, 10, -100, 300, -100, 300, 100, 10, 100), '{}', 'a centre outside'),
  (pg_temp.park(at, 100, -200, 400, -200, 400, 200, 100, 200), '{"roundSeconds":[60]}', 'a centre 100 m outside'),
  (pg_temp.park(at, 0, -100, 300, -100, 300, 100, 0, 100), '{}', 'a centre on the edge'),
  (pg_temp.park(at, -60, -60, 400, -60, 400, 160, 0, 160, 0, 120, 360, 120, 360, 60, -60, 60), '{"roundSeconds":[60]}',
    'an intersection in two pieces'),
  (pg_temp.park(at, -60, -60, 190, -60, 190, 160, 0, 160, 0, 120, 160, 120, 160, 60, -60, 60), '{"startRadiusM":300,"shrinkPct":30,"roundSeconds":[60,60,60]}',
    'pieces that separate in a later round'),
  (pg_temp.square(at, 7100), '{}', 'corners just beyond 10 km'),
  ('{"type":"Polygon","coordinates":[[[-90,-80],[90,-80],[90,80],[-90,80],[-90,-80]]]}', '{}', 'half the planet'))
  as t(shape, patch, label);
select is(pg_temp.rounds(pg_temp.park(at, -60, -60, 190, -60, 190, 160, 0, 160, 0, 120, 160, 120, 160, 60, -60, 60),
  '{"startRadiusM":300,"roundSeconds":[60]}'), 1::bigint, 'The same shape is connected in the first circle') from origin;
select is((select count(*) from game.zone_schedule(pg_temp.game('{"center":{"lat":0,"lng":180},"parkOutline":{
  "type":"Polygon","coordinates":[[[179.998,-0.002],[-179.998,-0.002],[180,0.001],[-180,0.001],[179.998,-0.002]]]}}'))),
  0::bigint, 'One place spelled at both 180 and -180 is a duplicate vertex');
select * from finish();
rollback;
