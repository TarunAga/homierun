-- W05. Lobby rules, invites, readiness and zone previews. Implementations run
-- as homierun_engine. W06 owns wire_time, reply, advance and cancel, which are
-- only called from PL/pgSQL bodies so this migration also applies alone.
grant create on schema game, api to homierun_engine;
set role homierun_engine;

-- ---------------------------------------------------------------------------
-- Errors and input shapes. These mirror src/contracts/inputs.ts. Parsers
-- return a canonical value, or null for anything the contract rejects.
-- ---------------------------------------------------------------------------
create function game.failure(p_code text, p_retry_after_ms integer default null) returns jsonb
language sql immutable set search_path = ''
return jsonb_strip_nulls(jsonb_build_object(
  'ok', false, 'code', p_code, 'retryAfterMs', p_retry_after_ms));

create function game.has_keys(p_object jsonb, p_required text[], p_optional text[] default '{}')
returns boolean language sql immutable set search_path = ''
return case when jsonb_typeof(p_object) = 'object'
  then p_object ?& p_required and p_object - (p_required || p_optional) = '{}'
  else false end;

-- Compare as doubles, exactly as the browser parsed the same JSON number.
-- Functions that store them raise extra_float_digits to keep every digit.
create function game.wire_number(p_value jsonb, p_min float8, p_max float8) returns float8
language sql immutable set search_path = ''
return case when jsonb_typeof(p_value) = 'number' and p_value::float8 between p_min and p_max
  then p_value::float8 end;

create function game.wire_integer(p_value jsonb, p_min bigint, p_max bigint) returns bigint
language sql immutable set search_path = ''
return case when game.wire_number(p_value, p_min, p_max) = trunc(game.wire_number(p_value, p_min, p_max))
  then p_value::float8::bigint end;

create function game.wire_uuid(p_value jsonb) returns uuid
language sql immutable set search_path = ''
return case when jsonb_typeof(p_value) = 'string' and p_value #>> '{}' ~
  '^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|0{8}(-0{4}){3}-0{12}|f{8}(-f{4}){3}-f{12})$'
  then (p_value #>> '{}')::uuid end;

-- Postgres has no grapheme segmenter, so classify each code point and count
-- clusters. The count is never lower than Intl.Segmenter's. It can be higher
-- for old Hangul jamo, prepended marks, combining marks outside the BMP and
-- Indic conjuncts, where current browsers join what older ones split. The
-- code point cap bounds stacked marks, which the browser schema leaves open.
create function game.normalize_name(p_name jsonb) returns text
language plpgsql immutable set search_path = '' as $$
declare
  name text := p_name #>> '{}';
  -- Letters, decimal digits and punctuation, plus the BMP's other numbers.
  visible constant text := '[[:alnum:][:punct:]\u00b2\u00b3\u00b9\u00bc-\u00be\u09f4-\u09f9'
    '\u0b72-\u0b77\u0bf0-\u0bf2\u0c78-\u0c7e\u0d58-\u0d5e\u0d70-\u0d78\u0f2a-\u0f33\u1369-\u137c'
    '\u16ee-\u16f0\u17f0-\u17f9\u19da\u2070\u2074-\u2089\u2150-\u2189\u2460-\u24ff\u2776-\u2793'
    '\u2cfd\u3007\u3021-\u3029\u3038-\u303a\u3192-\u3195\u3220-\u32bf\ua6e6-\ua6ef\ua830-\ua835]';
  -- Symbols. The builtin class leaves out the enclosed letters.
  symbol constant text := '[[:punct:]\U0001F130-\U0001F149\U0001F150-\U0001F169\U0001F170-\U0001F189]';
  kinds text;
begin
  if jsonb_typeof(p_name) is distinct from 'string' or octet_length(name) > 4096
    or name ~ '[\u0001-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]' collate "C"
    then return null; end if;
  name := normalize(btrim(name, U&' \00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008'
    '\2009\200A\2028\2029\202F\205F\3000\FEFF'), nfc);
  if char_length(name) not between 1 and 512 or not (
    name ~ visible collate "und-x-icu" or name ~ symbol collate "pg_c_utf8") then return null; end if;

  select string_agg(case
    when ch ~ '[\u00ad\u180e\u200b\u2028\u2029\u2060-\u206f\ufeff\ufff0-\ufffb\U00013430-\U0001343F\U0001BCA0-\U0001BCA3\U0001D173-\U0001D17A\U000E0000-\U000E001F\U000E0080-\U000E00FF\U000E01F0-\U000E0FFF]' collate "C"
      then 'C' -- Always stands alone
    when ch = U&'\200D' then 'Z'
    when ch ~ '[\u0e33\u0eb3\u200c\uff9e\uff9f\U0001F3FB-\U0001F3FF\U000E0020-\U000E007F\U000E0100-\U000E01EF]' collate "C"
      or (ascii(ch) < 65536 and ch ~ '[[:graph:]]' collate "und-x-icu"
        and ch !~ visible collate "und-x-icu" and ch !~ symbol collate "pg_c_utf8"
        and ch !~ '[\u102b\u102c\u1038\u1062-\u1064\u1067-\u106d\u1083\u1087-\u108c\u108f\u109a-\u109c\u1a61\u1a63\u1a64\uaa7b\uaa7d\ue000-\uf8ff]' collate "C")
      then 'E' -- Extends the previous character
    when ch ~ '[\U0001F1E6-\U0001F1FF]' collate "C" then 'R' -- Pairs into a flag
    when ch ~ '[\u2194\u2195\u2640\u2642\u2695\u2696\u26a7\u26d3\u26f9\u2708\u2764\u27a1\u2b1b\U0001F300-\U0001F3FA\U0001F400-\U0001F53D\U0001F546-\U0001F64F\U0001F680-\U0001F6D7\U0001F6DC-\U0001F6EC\U0001F6F0-\U0001F6FC\U0001F90C-\U0001F93A\U0001F93C-\U0001F945\U0001F947-\U0001F9FF\U0001FA70-\U0001FAF8]' collate "C"
      then 'P' -- Joins the next pictograph through a ZWJ
    else 'X' end, '' order by n)
  into kinds from string_to_table(name, null) with ordinality as chars(ch, n);
  if regexp_count(kinds, 'RR[EZ]*|P([EZ]*ZP)*[EZ]*|C|[XREZP][EZ]*') > 24 then return null; end if;
  return name;
end $$;

create function game.normalize_fix(p_fix jsonb) returns jsonb
language plpgsql immutable set search_path = '' set extra_float_digits = 1 as $$
declare fix jsonb;
begin
  if not game.has_keys(p_fix, '{fixId,lat,lng,accuracyM,capturedAt}')
    or jsonb_typeof(p_fix -> 'capturedAt') <> 'string' or p_fix ->> 'capturedAt' !~
      '^[0-9]{4}-[0-9]{2}-[0-9]{2}T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]\.[0-9]{3}Z$'
    or (p_fix ->> 'capturedAt')::timestamptz is null then return null; end if;
  fix := jsonb_build_object(
    'fixId', game.wire_uuid(p_fix -> 'fixId'),
    'lat', game.wire_number(p_fix -> 'lat', -90, 90),
    'lng', game.wire_number(p_fix -> 'lng', -180, 180),
    'accuracyM', game.wire_number(p_fix -> 'accuracyM', 5e-324, 1.7976931348623157e308),
    'capturedAt', p_fix -> 'capturedAt');
  return case when jsonb_strip_nulls(fix) = fix then fix end;
exception when data_exception then return null;
end $$;

-- One closed GeoJSON ring with 3-100 distinct vertices. PostGIS checks the
-- topology and playable area in zone_schedule.
create function game.normalize_outline(p_outline jsonb) returns jsonb
language plpgsql immutable set search_path = '' set extra_float_digits = 1 as $$
declare
  ring jsonb := p_outline #> '{coordinates,0}';
  size integer;
  canonical jsonb;
  usable integer;
  vertices integer;
begin
  if not game.has_keys(p_outline, '{type,coordinates}') or p_outline -> 'type' <> '"Polygon"'
    or jsonb_typeof(p_outline -> 'coordinates') <> 'array'
    or jsonb_array_length(p_outline -> 'coordinates') <> 1
    or jsonb_typeof(ring) <> 'array' then return null; end if;
  size := jsonb_array_length(ring);
  if size not between 4 and 101 then return null; end if;
  select jsonb_agg(jsonb_build_array(lng, lat) order by n), count(lng + lat),
    count(distinct (lng, lat)) filter (where n < size)
  into canonical, usable, vertices
  from jsonb_array_elements(ring) with ordinality as points(point, n)
  cross join lateral (select
    case when jsonb_typeof(point) = 'array' and jsonb_array_length(point) = 2
      then game.wire_number(point -> 0, -180, 180) end as lng,
    game.wire_number(point -> 1, -90, 90) as lat) as parsed;
  if usable <> size or vertices <> size - 1 or canonical -> 0 <> canonical -> -1
    then return null; end if;
  return jsonb_build_object('type', 'Polygon', 'coordinates', jsonb_build_array(canonical));
exception when data_exception then return null;
end $$;

-- Radii come from the original radius in decimal arithmetic and round half up
-- once per round, matching computeSchedule. Expects canonical settings.
create function game.round_timing(p_settings jsonb)
returns table (round_index integer, radius_m numeric, min_break_seconds integer,
  break_seconds integer, starts_offset_s integer, ends_offset_s integer)
language plpgsql immutable strict set search_path = '' as $$
declare
  start_m constant numeric := (p_settings ->> 'startRadiusM')::numeric;
  retain constant numeric := (100 - (p_settings ->> 'shrinkPct')::integer) * 0.01;
  total constant integer := jsonb_array_length(p_settings -> 'roundSeconds');
  factor numeric := 1;
  next_m numeric := round(start_m, 3);
begin
  ends_offset_s := (p_settings ->> 'dispersalSeconds')::integer;
  break_seconds := 0;
  for i in 1..total loop
    round_index := i;
    radius_m := next_m;
    starts_offset_s := ends_offset_s + break_seconds;
    ends_offset_s := starts_offset_s + (p_settings -> 'roundSeconds' ->> (i - 1))::integer;
    min_break_seconds := 0;
    break_seconds := 0;
    if i < total then
      factor := factor * retain;
      next_m := round(start_m * factor, 3);
      min_break_seconds := greatest(15, ceil(radius_m - next_m));
      break_seconds := coalesce((p_settings -> 'breakSeconds' ->> (i - 1))::integer, min_break_seconds);
    end if;
    return next;
  end loop;
end $$;

create function game.normalize_settings(p_settings jsonb) returns jsonb
language plpgsql immutable set search_path = '' set extra_float_digits = 1 as $$
declare
  settings jsonb;
  start_mm float8;
  outline jsonb := coalesce(p_settings -> 'parkOutline', 'null');
  rounds jsonb := p_settings -> 'roundSeconds';
  breaks jsonb := p_settings -> 'breakSeconds';
  total integer;
  active bigint;
begin
  if not game.has_keys(p_settings,
      '{center,startRadiusM,shrinkPct,catchM,taggerCount,roundSeconds}',
      '{parkOutline,dispersalSeconds,breakSeconds}')
    or not game.has_keys(p_settings -> 'center', '{lat,lng}')
    or jsonb_typeof(rounds) <> 'array' or jsonb_array_length(rounds) not between 1 and 10
    then return null; end if;

  -- Whole millimetres, with the same float tolerance as the contract schema.
  start_mm := game.wire_number(p_settings -> 'startRadiusM', 100, 3000) / 0.001::float8;
  if start_mm is null or abs(start_mm - round(start_mm)) >= 4 * 2.220446049250313e-16 * start_mm
    then return null; end if;
  if outline <> 'null' then
    outline := game.normalize_outline(outline);
    if outline is null then return null; end if;
  end if;

  select jsonb_agg(seconds order by n), count(seconds), sum(seconds) into rounds, total, active
  from (select game.wire_integer(value, 30, 900) as seconds, n
    from jsonb_array_elements(rounds) with ordinality as r(value, n)) as parsed;
  if total <> jsonb_array_length(rounds) or active > 3600 then return null; end if;

  if breaks is null then
    select coalesce(jsonb_agg(null::integer), '[]') into breaks from generate_series(2, total);
  elsif jsonb_typeof(breaks) <> 'array' or jsonb_array_length(breaks) <> total - 1 or exists (
    select from jsonb_array_elements(breaks) as b(value)
    where value <> 'null' and game.wire_integer(value, 15, 1800) is null) then return null;
  else
    select coalesce(jsonb_agg(game.wire_integer(value, 15, 1800) order by n), '[]') into breaks
    from jsonb_array_elements(breaks) with ordinality as b(value, n);
  end if;

  settings := jsonb_build_object(
    'center', jsonb_build_object(
      'lat', game.wire_number(p_settings #> '{center,lat}', -90, 90),
      'lng', game.wire_number(p_settings #> '{center,lng}', -180, 180)),
    'startRadiusM', trim_scale(round(start_mm)::numeric / 1000),
    'shrinkPct', game.wire_integer(p_settings -> 'shrinkPct', 5, 30),
    'catchM', game.wire_integer(p_settings -> 'catchM', 15, 100),
    'taggerCount', game.wire_integer(p_settings -> 'taggerCount', 1, 19),
    'roundSeconds', rounds,
    'dispersalSeconds', case when p_settings ? 'dispersalSeconds'
      then game.wire_integer(p_settings -> 'dispersalSeconds', 15, 900) else 30 end);
  if jsonb_strip_nulls(settings) <> settings then return null; end if;
  settings := settings || jsonb_build_object('parkOutline', outline, 'breakSeconds', breaks);

  if exists (select from game.round_timing(settings) t
    where t.radius_m < greatest(50, 2 * (settings ->> 'catchM')::integer)
      or t.break_seconds < t.min_break_seconds) then return null; end if;
  return settings;
exception when data_exception then return null;
end $$;

-- ---------------------------------------------------------------------------
-- Park geometry. Work in metres on an azimuthal equidistant plane around the
-- centre. Distances from the centre are exact there at any latitude and across
-- the antimeridian, so a zone is a true disk. An outline edge is the straight
-- line on that plane, which is the short way round on the ground.
-- ---------------------------------------------------------------------------
create function game.to_local(p_shape gis.geometry, p_center jsonb) returns gis.geometry
language sql immutable set search_path = ''
return gis.st_transform(p_shape, '+proj=longlat +datum=WGS84 +no_defs',
  format('+proj=aeqd +lat_0=%s +lon_0=%s +datum=WGS84 +units=m', p_center ->> 'lat', p_center ->> 'lng'));

create function game.from_local(p_shape gis.geometry, p_center jsonb) returns gis.geometry
language sql immutable set search_path = ''
return gis.st_setsrid(gis.st_transform(p_shape,
  format('+proj=aeqd +lat_0=%s +lon_0=%s +datum=WGS84 +units=m', p_center ->> 'lat', p_center ->> 'lng'),
  '+proj=longlat +datum=WGS84 +no_defs'), 4326);

-- The usable outline in metres. Null without an outline, or when it is not a
-- simple ring around the centre. Edges further than 100 km from the centre
-- would no longer match the line a map draws, so refuse them.
create function game.local_outline(p_settings jsonb) returns gis.geometry
language plpgsql immutable set search_path = '' as $$
declare
  outline jsonb := nullif(p_settings -> 'parkOutline', 'null');
  origin constant gis.geometry := gis.st_point(0, 0);
  park gis.geometry;
begin
  if outline is null then return null; end if;
  -- One place on the ground can have two spellings at 180 degrees or a pole.
  if exists (select from jsonb_array_elements(outline #> '{coordinates,0}') with ordinality as r(point, n)
    where n > 1 group by point -> 1,
      case when abs((point ->> 1)::float8) = 90 then 0 else mod((point ->> 0)::numeric + 180, 360) end
    having count(*) > 1) then return null; end if;
  park := game.to_local(gis.st_geomfromgeojson(outline), p_settings -> 'center');
  if gis.st_maxdistance(park, origin) <= 100000
    and (gis.st_isvaliddetail(park)).valid and gis.st_contains(park, origin) then return park; end if;
  return null;
end $$;

-- Metres from a position to the nearest outline edge, negative outside. Null
-- without an outline. Check the circle separately with a geography distance.
create function game.perimeter_margin(p_settings jsonb, p_lat float8, p_lng float8) returns float8
language plpgsql immutable set search_path = '' as $$
declare
  park gis.geometry := game.local_outline(p_settings);
  place gis.geometry;
begin
  if park is null then return null; end if;
  place := game.to_local(gis.st_point(p_lng, p_lat, 4326), p_settings -> 'center');
  return gis.st_distance(place, gis.st_boundary(park))
    * case when gis.st_contains(park, place) then 1 else -1 end;
end $$;

-- Preview and start both use this calculation. Clipped zones are single
-- counterclockwise WGS84 rings with longitudes in [-180,180]. A ring across
-- the antimeridian jumps between signs, so cast to geography or unwrap it
-- around the centre before planar work.
create function game.zone_schedule(p_settings jsonb)
returns table (round_index integer, radius_m numeric, clipped_zone gis.geometry, min_break_seconds integer,
  break_seconds integer, starts_offset_s integer, ends_offset_s integer)
language plpgsql immutable set search_path = '' as $$
declare
  settings constant jsonb := game.normalize_settings(p_settings);
  origin constant gis.geometry := gis.st_point(0, 0);
  park gis.geometry;
  zone gis.geometry;
  zones gis.geometry[] := '{}';
  previous_area float8 := 'Infinity';
  step record;
begin
  if settings is null then return; end if;
  if settings -> 'parkOutline' <> 'null' then
    park := game.local_outline(settings);
    -- Every scheduled radius already covers this central disk.
    if park is null or gis.st_distance(origin, gis.st_boundary(park))
      < greatest(50, 2 * (settings ->> 'catchM')::integer) - 0.001 then return; end if;
    for step in select t.round_index, t.radius_m from game.round_timing(settings) t loop
      -- A later circle around the whole park cannot have shrunk the area.
      if step.round_index > 1 and gis.st_maxdistance(park, origin) <= step.radius_m then return; end if;
      -- 128 segments stay inside the true circle by at most 0.91 m at 3 km.
      zone := gis.st_collectionextract(
        gis.st_intersection(park, gis.st_buffer(origin, step.radius_m, 32)), 3);
      if gis.st_numgeometries(zone) <> 1 or gis.st_area(zone) >= previous_area then return; end if;
      previous_area := gis.st_area(zone);
      zones := array_append(zones, game.from_local(
        gis.st_forcepolygonccw(gis.st_geometryn(zone, 1)), settings -> 'center'));
    end loop;
  end if;
  return query select t.round_index, t.radius_m, zones[t.round_index], t.min_break_seconds,
    t.break_seconds, t.starts_offset_s, t.ends_offset_s from game.round_timing(settings) t;
exception when internal_error or data_exception then return; -- Unusable geometry
end $$;

set role postgres;
revoke create on schema game, api from homierun_engine;
