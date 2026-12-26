begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select no_plan();

-- Expected values below come from src/contracts. Keep the two in step.
create temporary table base on commit drop as select '{"center":{"lat":0,"lng":0},
  "startRadiusM":200,"shrinkPct":15,"catchM":25,"taggerCount":1,
  "roundSeconds":[300,240,180,120,60]}'::jsonb as settings;

select is(game.failure('NOT_READY'), '{"ok":false,"code":"NOT_READY"}', 'Omit an absent retry delay');
select is(game.failure('RATE_LIMITED', 250), '{"ok":false,"code":"RATE_LIMITED","retryAfterMs":250}',
  'Include a retry delay');

select is(game.normalize_settings(settings), settings
  || '{"parkOutline":null,"dispersalSeconds":30,"breakSeconds":[null,null,null,null]}',
  'Fill every default') from base;
select is(game.normalize_settings(game.normalize_settings(settings)), game.normalize_settings(settings),
  'Canonical settings are stable') from base;
select is(game.normalize_settings(settings || '{"roundSeconds":[30]}') -> 'breakSeconds', '[]',
  'A single round has no break') from base;
select is(game.normalize_settings(settings || '{"startRadiusM":2000.0,"taggerCount":19}') ->> 'startRadiusM', '2000',
  'Accept 2,000 m written as a decimal') from base;
select isnt(game.normalize_settings(settings || '{"startRadiusM":3000}'), null, 'Accept 3,000 m') from base;
select is(game.normalize_settings(settings || '{"startRadiusM":921.9209999999999}') ->> 'startRadiusM', '921.921',
  'Tolerate float noise around a whole millimetre') from base;
select is(game.normalize_settings(settings || '{"center":{"lat":32.43919378260114,"lng":-96.61308284691214}}')
  -> 'center', '{"lat":32.43919378260114,"lng":-96.61308284691214}', 'Keep every coordinate digit') from base;
select isnt(game.normalize_settings(settings || '{"breakSeconds":[30,null,22,1800]}'), null,
  'Accept breaks at the exact minimum and maximum') from base;
select isnt(game.normalize_settings(settings || '{"catchM":52}'), null, 'Catch distance at half the last radius') from base;

select is(game.normalize_settings(settings || patch::jsonb), null, 'Reject settings ' || patch)
from base cross join unnest(array[
  '{"startRadiusM":3001}', '{"startRadiusM":99.999}', '{"startRadiusM":200.0001}', '{"startRadiusM":"200"}',
  '{"startRadiusM":1e400}', '{"startRadiusM":null}', '{"taggerCount":0}', '{"taggerCount":20}', '{"taggerCount":1.5}',
  '{"shrinkPct":4}', '{"shrinkPct":31}', '{"shrinkPct":30}', '{"catchM":14}', '{"catchM":101}', '{"catchM":53}',
  '{"roundSeconds":[]}', '{"roundSeconds":[29]}', '{"roundSeconds":[901]}', '{"roundSeconds":[900,900,900,900,30]}',
  '{"roundSeconds":[30,30,30,30,30,30,30,30,30,30,30]}', '{"roundSeconds":[30,null]}', '{"roundSeconds":300}',
  '{"dispersalSeconds":14}', '{"dispersalSeconds":901}', '{"dispersalSeconds":null}',
  '{"breakSeconds":[30]}', '{"breakSeconds":[29,null,null,null]}', '{"breakSeconds":[null,null,null,1801]}',
  '{"breakSeconds":[null,null,null,null,null]}', '{"breakSeconds":null}', '{"breakSeconds":[30.5,null,null,null]}',
  '{"center":{"lat":91,"lng":0}}', '{"center":{"lat":0,"lng":181}}', '{"center":{"lat":0,"lng":0,"role":1}}',
  '{"center":[0,0]}', '{"parkOutline":{}}', '{"role":"tagger"}', '{"serverNow":null}']) as patch;
select is(game.normalize_settings(settings - field), null, 'Require ' || field) from base
  cross join unnest(array['center','startRadiusM','shrinkPct','catchM','taggerCount','roundSeconds']) as field;
select is(game.normalize_settings(value::jsonb), null, 'Reject a non-object') from unnest(array['null','[]','1','"x"']) value;
select is(game.normalize_settings(null), null, 'Reject missing settings');

-- Radii match computeSchedule, including round half up from the original.
select results_eq($$select radius_m, starts_offset_s, ends_offset_s, min_break_seconds, break_seconds
  from base, game.round_timing(game.normalize_settings(settings)) $$, $$values
  (200.000,30,330,30,30), (170.000,360,600,26,26), (144.500,626,806,22,22),
  (122.825,828,948,19,19), (104.401,967,1027,0,0)$$, 'Every row in the default schedule');
select results_eq($$select radius_m, starts_offset_s, ends_offset_s, break_seconds
  from base, game.round_timing(game.normalize_settings(settings || '{"roundSeconds":[30,45]}')) $$,
  $$values (200.000,30,60,30), (170.000,90,135,0)$$, 'Custom [30,45] schedule');
select results_eq($$select min_break_seconds from base,
  game.round_timing(game.normalize_settings(settings || '{"startRadiusM":3000}')) $$,
  'values (450), (383), (326), (277), (0)', 'Automatic 3 km breaks');
select results_eq($$select break_seconds, max(ends_offset_s) over () from base,
  game.round_timing(game.normalize_settings(settings ||
    '{"startRadiusM":3000,"dispersalSeconds":90,"breakSeconds":[510,null,null,null]}')) $$,
  'values (510,2486), (383,2486), (326,2486), (277,2486), (0,2486)', 'Longer dispersal and break add 120 s');
select is((select radius_m from base, game.round_timing(game.normalize_settings(settings ||
  '{"startRadiusM":100,"shrinkPct":6,"catchM":15,"roundSeconds":[30,30,30,30,30,30]}')) where round_index = 6),
  73.390, 'No accumulated rounding error');
select is((select radius_m from base, game.round_timing(game.normalize_settings(settings ||
  '{"startRadiusM":100.01,"shrinkPct":5,"roundSeconds":[30,30]}')) where round_index = 2),
  95.010, 'Round half a millimetre up');

-- Names
select is(game.normalize_name(to_jsonb(raw)), wanted, 'Normalize ' || label) from (values
  (E'  Jose\u0301\u3000', 'José', 'whitespace and accents'),
  (repeat('x', 24), repeat('x', 24), '24 letters'),
  (repeat('🏃', 24), repeat('🏃', 24), '24 emoji'),
  (repeat('👩🏽‍🚀', 24), repeat('👩🏽‍🚀', 24), '24 joined emoji'),
  (repeat('🇮🇳', 24), repeat('🇮🇳', 24), '24 flags'),
  (repeat(E'क\u093f', 24), repeat(E'क\u093f', 24), '24 vowel signs')) as t(raw, wanted, label);
select is(game.normalize_name(to_jsonb(raw)), null, 'Reject ' || label) from (values
  ('', 'an empty name'), ('  ', 'spaces'), (E'\u200b', 'a zero-width space'), (E'A\n', 'a control character'),
  (E'\u0301', 'a lone accent'), (E'A\u202e', 'bidirectional control'), (repeat('x', 25), '25 letters'),
  (repeat('🇮🇳', 25), '25 flags'), (repeat('👩🏽‍🚀', 25), '25 joined emoji'),
  ('a' || repeat(E'\u0323', 600), 'unbounded stacked marks')) as t(raw, label);
select is(game.normalize_name('5'), null, 'A name must be a string');

-- Fixes and outlines
create temporary table fix on commit drop as select '{"fixId":"aa0f2d03-3c4b-4af5-8d5b-b8eff3a45bc2",
  "lat":0.001,"lng":0.002,"accuracyM":6,"capturedAt":"2026-12-15T10:01:02.000Z"}'::jsonb as value;
select is(game.normalize_fix(value), value, 'Accept the documented fix') from fix;
select is(game.normalize_fix(value || patch::jsonb), null, 'Reject fix ' || patch) from fix cross join unnest(array[
  '{"lat":91}', '{"lng":-181}', '{"accuracyM":0}', '{"actor":1}', '{"capturedAt":"2026-12-15T10:01:02Z"}',
  '{"capturedAt":"2026-12-15T10:01:02.000+01:00"}', '{"capturedAt":"2026-02-29T10:01:02.000Z"}',
  '{"fixId":"aa0f2d03"}', '{"lat":null}']) as patch;
create function pg_temp.ring(p_points jsonb) returns jsonb language sql as
  $$ select game.normalize_outline(jsonb_build_object('type','Polygon','coordinates',jsonb_build_array(p_points))) $$;
create function pg_temp.fan(p_vertices integer) returns jsonb language sql as
  $$ select jsonb_agg(jsonb_build_array(i % p_vertices, 0) order by i) from generate_series(0, p_vertices) i $$;
select isnt(pg_temp.ring('[[120,0],[120,1],[121,1],[120,0]]'), null, 'Three distinct vertices');
select isnt(pg_temp.ring(pg_temp.fan(100)), null, '100 distinct vertices');
select is(pg_temp.ring(points), null, 'Reject ' || label) from (values
  (pg_temp.fan(101), '101 vertices'), (pg_temp.fan(2), 'two vertices'),
  ('[[120,0],[120,1],[121,1],[121,0]]', 'an open ring'), ('[[0,0],[0,1],[0,0],[1,1],[0,0]]', 'a repeated vertex'),
  ('[[0,120],[1,120],[1,121],[0,120]]', 'latitude first'), ('[[0,0,1],[0,1,1],[1,1,1],[0,0,1]]', 'altitude'),
  ('[[0,0],[0,null],[1,1],[0,0]]', 'a null coordinate')) as t(points, label);
select is(game.normalize_outline(value::jsonb), null, 'Reject a hole, collection or extra field') from unnest(array[
  '{"type":"Polygon","coordinates":[[[0,0],[0,9],[9,9],[0,0]],[[1,2],[1,3],[2,3],[1,2]]]}',
  '{"type":"MultiPolygon","coordinates":[[[[0,0],[0,9],[9,9],[0,0]]]]}',
  '{"type":"Polygon","coordinates":[[[0,0],[0,9],[9,9],[0,0]]],"crs":null}']) value;
select * from finish();
rollback;
