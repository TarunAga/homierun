-- W05. Lobby rules, invites, readiness and zone previews. Implementations run
-- as homierun_engine. W06 owns wire_time, reply, advance and cancel, which are
-- only called from PL/pgSQL bodies so this migration also applies alone.
grant create on schema game, api to homierun_engine;

-- Digests of invites that a lobby has given up. They stay refused everywhere
-- until that lobby ends, so an old link can never work again.
create table game.revoked_invites (
  digest bytea primary key,
  lobby_id uuid not null references game.lobbies on delete cascade
);
create index revoked_invites_lobby on game.revoked_invites(lobby_id);
alter table game.revoked_invites enable row level security;
alter table game.revoked_invites force row level security;
create policy engine_access on game.revoked_invites to homierun_engine using (true) with check (true);
grant select, insert, delete on game.revoked_invites to homierun_engine;
set role homierun_engine;

-- ---------------------------------------------------------------------------
-- Errors and input shapes. These mirror src/contracts/inputs.ts. Parsers
-- return a canonical value, or null for anything the contract rejects.
-- ---------------------------------------------------------------------------
create function game.failure(p_code text, p_retry_after_ms integer default null) returns jsonb
language sql stable set search_path = ''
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
language plpgsql stable set search_path = '' set extra_float_digits = 1 as $$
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
language plpgsql stable set search_path = '' set extra_float_digits = 1 as $$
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
language plpgsql stable set search_path = '' set extra_float_digits = 1 as $$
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
language sql stable set search_path = ''
return gis.st_transform(p_shape, '+proj=longlat +datum=WGS84 +no_defs',
  format('+proj=aeqd +lat_0=%s +lon_0=%s +datum=WGS84 +units=m', p_center ->> 'lat', p_center ->> 'lng'));

create function game.from_local(p_shape gis.geometry, p_center jsonb) returns gis.geometry
language sql stable set search_path = ''
return gis.st_setsrid(gis.st_transform(p_shape,
  format('+proj=aeqd +lat_0=%s +lon_0=%s +datum=WGS84 +units=m', p_center ->> 'lat', p_center ->> 'lng'),
  '+proj=longlat +datum=WGS84 +no_defs'), 4326);

-- The usable outline in metres. Null without an outline, or when it is not a
-- simple ring around the centre. A long edge bends away from the straight line
-- a map draws, so corners must lie within 10 km of the centre. The widest gap
-- is then about 8 m at 45 degrees of latitude and 22 m at 70. At 100 km it
-- would pass 700 m.
create function game.local_outline(p_settings jsonb) returns gis.geometry
language plpgsql stable set search_path = '' as $$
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
  if gis.st_maxdistance(park, origin) <= 10000
    and (gis.st_isvaliddetail(park)).valid and gis.st_contains(park, origin) then return park; end if;
  return null;
end $$;

-- Metres from a position to the nearest outline edge, negative outside. Null
-- without an outline. Check the circle separately with a geography distance.
create function game.perimeter_margin(p_settings jsonb, p_lat float8, p_lng float8) returns float8
language plpgsql stable set search_path = '' as $$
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
language plpgsql stable set search_path = '' as $$
declare
  settings constant jsonb := game.normalize_settings(p_settings);
  origin constant gis.geometry := gis.st_point(0, 0);
  park gis.geometry;
  zone gis.geometry;
  zones gis.geometry[];
  previous_area float8 := float8 'Infinity';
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

-- ---------------------------------------------------------------------------
-- Commands. Each parser returns canonical input or null. run_command applies
-- the shared order: shape, throttle, locks, due transitions, retry claim,
-- then one mutation.
-- ---------------------------------------------------------------------------
create function game.complete(p_command jsonb) returns jsonb
language sql immutable set search_path = ''
return case when not exists (select from jsonb_each(p_command) where value = 'null') then p_command end;

create function game.wire_text(p_value jsonb, p_pattern text) returns text
language sql immutable set search_path = ''
return case when jsonb_typeof(p_value) = 'string' and p_value #>> '{}' ~ p_pattern then p_value #>> '{}' end;

create function game.parse_create(p_input jsonb) returns jsonb
language sql stable set search_path = ''
return case when game.has_keys(p_input, '{requestId,name,settings,inviteToken,joinCode}')
  then game.complete(jsonb_build_object(
    'requestId', game.wire_uuid(p_input -> 'requestId'),
    'name', game.normalize_name(p_input -> 'name'),
    'settings', game.normalize_settings(p_input -> 'settings'),
    'inviteToken', game.wire_text(p_input -> 'inviteToken', '^[0-9a-f]{32}$'),
    'joinCode', game.wire_text(p_input -> 'joinCode', '^[A-HJ-NP-Z2-9]{8}$'))) end;

create function game.parse_join(p_input jsonb) returns jsonb
language sql stable set search_path = ''
return game.complete(jsonb_build_object(
    'requestId', game.wire_uuid(p_input -> 'requestId'),
    'name', game.normalize_name(p_input -> 'name'))
  || case when game.has_keys(p_input, '{requestId,name,inviteToken}')
      then jsonb_build_object('inviteToken', game.wire_text(p_input -> 'inviteToken', '^[0-9a-f]{32}$'))
    when game.has_keys(p_input, '{requestId,name,joinCode}')
      then jsonb_build_object('joinCode', game.wire_text(p_input -> 'joinCode', '^[A-HJ-NP-Z2-9]{8}$'))
    end);

create function game.parse_preview(p_input jsonb) returns jsonb
language sql stable set search_path = ''
return case when game.has_keys(p_input, '{requestId,settings}')
  then game.complete(jsonb_build_object(
    'requestId', game.wire_uuid(p_input -> 'requestId'),
    'settings', game.normalize_settings(p_input -> 'settings'))) end;

create function game.parse_manage(p_input jsonb) returns jsonb
language plpgsql stable set search_path = '' as $$
declare
  fields text[];
  extra jsonb := jsonb '{}';
begin
  case p_input ->> 'action'
    when 'replace_settings' then
      fields := '{settings}';
      extra := jsonb_build_object('settings', game.normalize_settings(p_input -> 'settings'));
    when 'rotate_invite' then
      fields := '{inviteToken,joinCode}';
      extra := jsonb_build_object(
        'inviteToken', game.wire_text(p_input -> 'inviteToken', '^[0-9a-f]{32}$'),
        'joinCode', game.wire_text(p_input -> 'joinCode', '^[A-HJ-NP-Z2-9]{8}$'));
    when 'remove_member', 'transfer_leader' then
      fields := '{targetSeatId}';
      extra := jsonb_build_object('targetSeatId', game.wire_uuid(p_input -> 'targetSeatId'));
    when 'cancel', 'leave' then fields := '{}';
    else return null;
  end case;
  if not game.has_keys(p_input, '{requestId,lobbyId,settingsVersion,action}' || fields) then return null; end if;
  return game.complete(extra || jsonb_build_object(
    'requestId', game.wire_uuid(p_input -> 'requestId'),
    'lobbyId', game.wire_uuid(p_input -> 'lobbyId'),
    'settingsVersion', game.wire_integer(p_input -> 'settingsVersion', 0, 9007199254740991),
    'action', p_input -> 'action'));
end $$;

create function game.parse_ready(p_input jsonb) returns jsonb
language sql stable set search_path = ''
return case when p_input -> 'ready' = to_jsonb(game.has_keys(p_input,
    '{requestId,lobbyId,settingsVersion,ready,fix}'))
    and game.has_keys(p_input, '{requestId,lobbyId,settingsVersion,ready}', '{fix}')
  then game.complete(jsonb_build_object(
    'requestId', game.wire_uuid(p_input -> 'requestId'),
    'lobbyId', game.wire_uuid(p_input -> 'lobbyId'),
    'settingsVersion', game.wire_integer(p_input -> 'settingsVersion', 0, 9007199254740991),
    'ready', p_input -> 'ready')
    || case when p_input ? 'fix' then jsonb_build_object('fix', game.normalize_fix(p_input -> 'fix'))
      else '{}' end) end;

create function game.parse_command(p_operation text, p_input jsonb) returns jsonb
language plpgsql stable set search_path = '' as $$
begin
  -- A full settings payload with 100 vertices takes a few kilobytes.
  if p_input is null or pg_column_size(p_input) > 65536 then return null; end if;
  return case p_operation
    when 'create_lobby_v1' then game.parse_create(p_input)
    when 'join_lobby_v1' then game.parse_join(p_input)
    when 'preview_zones_v1' then game.parse_preview(p_input)
    when 'manage_lobby_v1' then game.parse_manage(p_input)
    when 'set_ready_v1' then game.parse_ready(p_input) end;
exception when data_exception then return null;
end $$;

-- Abort a mutation and its retry claim. run_command returns the code.
create function game.reject(p_code text) returns void
language plpgsql set search_path = '' as $$
begin
  raise exception using errcode = 'HR001', message = p_code;
end $$;

-- A success without a snapshot, for previews, leaving and a retried cancel.
create function game.receipt(p_now timestamptz) returns jsonb
language plpgsql set search_path = '' as $$
begin
  return jsonb_build_object('ok', true, 'serverNow', game.wire_time(p_now), 'deadline', null,
    'revision', null, 'tracking', null, 'snapshot', null);
end $$;

create function game.bind_request(p_operation text, p_command jsonb, p_lobby_id uuid) returns void
language sql set search_path = ''
begin atomic
  update game.request_keys set lobby_id = p_lobby_id where guest_id = game.actor()
    and operation = p_operation and request_id = (p_command ->> 'requestId')::uuid;
end;

-- Record activity on a waiting lobby. Pass p_visible once for each public
-- change. Lobbies last 30 minutes past any member activity, two hours at most.
create function game.touch_lobby(p_lobby_id uuid, p_seat_id uuid, p_now timestamptz, p_visible boolean)
returns void language sql set search_path = ''
begin atomic
  update game.members set heartbeat_at = p_now where lobby_id = p_lobby_id and seat_id = p_seat_id;
  update game.lobbies set last_active_at = p_now, revision = revision + p_visible::integer,
    expires_at = least(p_now + interval '30 minutes', created_at + interval '2 hours')
    where id = p_lobby_id and status = 'waiting';
end;

-- Apply transitions that are already due on a locked lobby. Callers run this
-- outside their mutation so it commits even when they return an error. W06's
-- advance and cancel each publish a new revision themselves.
create function game.settle_due(p_lobby_id uuid, p_now timestamptz) returns void
language plpgsql set search_path = '' as $$
declare lobby game.lobbies;
begin
  select * into lobby from game.lobbies where id = p_lobby_id;
  if lobby.status = 'playing' then
    perform game.advance(p_lobby_id, p_now);
  elsif lobby.status = 'waiting' and lobby.expires_at <= p_now then
    perform game.cancel(p_lobby_id, p_now, 'EXPIRED');
  end if;
end $$;

create function game.preview_zones(p_settings jsonb) returns jsonb
language plpgsql set search_path = '' as $$
declare preview jsonb;
begin
  select jsonb_build_object('totalSeconds', max(ends_offset_s), 'rounds', jsonb_agg(jsonb_build_object(
    'zone', jsonb_build_object('radiusM', trim_scale(radius_m), 'boundary', gis.st_asgeojson(clipped_zone)::jsonb),
    'minBreakSeconds', min_break_seconds, 'breakSeconds', break_seconds) order by round_index))
  into preview from game.zone_schedule(p_settings);
  if preview -> 'rounds' = 'null' then return game.failure('INVALID_INPUT'); end if;
  return game.receipt(clock_timestamp()) || jsonb_build_object('preview', preview);
end $$;

-- A keyed digest, so a leaked table cannot be searched for the short codes.
create function game.invite_digest(p_kind text, p_secret text) returns bytea
language sql set search_path = ''
return game.command_digest(jsonb_build_object(p_kind, p_secret));

-- A trigger on lobbies, so every path that drops an invite is covered,
-- including the start and end of a match.
create function game.remember_invite() returns trigger
language plpgsql set search_path = '' as $$
begin
  if new.status in ('finished', 'cancelled') then
    delete from game.revoked_invites where lobby_id = new.id;
  else
    insert into game.revoked_invites(digest, lobby_id)
      select digest, new.id from unnest(array[old.invite_digest, old.code_digest]) as digest
      where digest is not null on conflict do nothing;
  end if;
  return null;
end $$;

-- Call after storing new digests. Any wait on the unique indexes is over by
-- then, so this also sees an invite revoked in the meantime.
create function game.refuse_revoked(p_token bytea, p_code bytea) returns void
language plpgsql set search_path = '' as $$
begin
  if exists (select from game.revoked_invites where digest in (p_token, p_code))
    then perform game.reject('INVITE_UNAVAILABLE'); end if;
end $$;

create function game.resolve_invite(p_command jsonb) returns uuid
language plpgsql set search_path = '' as $$
declare
  kind constant text := case when p_command ? 'inviteToken' then 'inviteToken' else 'joinCode' end;
  digest constant bytea := game.invite_digest(kind, p_command ->> kind);
begin
  if kind = 'inviteToken' then return (select id from game.lobbies where invite_digest = digest); end if;
  return (select id from game.lobbies where code_digest = digest);
end $$;

create function game.create_lobby(p_command jsonb, p_now timestamptz) returns jsonb
language plpgsql set search_path = '' as $$
declare
  new_lobby constant uuid := gen_random_uuid();
  new_seat constant uuid := gen_random_uuid();
  token constant bytea := game.invite_digest('inviteToken', p_command ->> 'inviteToken');
  code constant bytea := game.invite_digest('joinCode', p_command ->> 'joinCode');
begin
  if exists (select from game.members where guest_id = game.actor() and participating)
    then perform game.reject('FORBIDDEN'); end if;
  if not exists (select from game.zone_schedule(p_command -> 'settings'))
    then perform game.reject('INVALID_INPUT'); end if;
  insert into game.lobbies(id, leader_seat_id, settings, revision, invite_digest, code_digest,
    created_at, last_active_at, expires_at)
  values (new_lobby, new_seat, p_command -> 'settings', 1, token, code, p_now, p_now, p_now + interval '30 minutes');
  perform game.refuse_revoked(token, code);
  insert into game.members(lobby_id, seat_id, guest_id, nickname, heartbeat_at)
  values (new_lobby, new_seat, game.actor(), p_command ->> 'name', p_now);
  perform game.bind_request('create_lobby_v1', p_command, new_lobby);
  return game.reply(new_lobby, new_seat, p_now);
end $$;

-- The caller holds the target's lock. Resolve again in case it was rotated,
-- revoked or started while waiting. The same guest gets its own seat back.
create function game.join_lobby(p_command jsonb, p_target uuid, p_now timestamptz) returns jsonb
language plpgsql set search_path = '' as $$
declare
  seat uuid;
  joined boolean := false;
begin
  if p_target is null or p_target is distinct from game.resolve_invite(p_command) or not exists (
    select from game.lobbies where id = p_target and status = 'waiting' and expires_at > p_now)
    then perform game.reject('INVITE_UNAVAILABLE'); end if;
  select seat_id into seat from game.members where lobby_id = p_target and guest_id = game.actor();
  if not found then
    if exists (select from game.members where guest_id = game.actor() and participating)
      then perform game.reject('FORBIDDEN'); end if;
    if (select count(*) from game.members where lobby_id = p_target) >= 20
      then perform game.reject('CAPACITY_REACHED'); end if;
    insert into game.members(lobby_id, guest_id, nickname) values (p_target, game.actor(), p_command ->> 'name')
      returning seat_id into seat;
    joined := true;
  end if;
  perform game.bind_request('join_lobby_v1', p_command, p_target);
  perform game.touch_lobby(p_target, seat, p_now, joined);
  return game.reply(p_target, seat, p_now);
end $$;

-- The caller holds the lobby lock. Recheck the permission, phase and version
-- under it. A missing seat means the lobby is unknown or the caller left.
create function game.manage_lobby(p_command jsonb, p_seat_id uuid, p_now timestamptz) returns jsonb
language plpgsql set search_path = '' as $$
declare
  action constant text := p_command ->> 'action';
  target constant uuid := (p_command ->> 'targetSeatId')::uuid;
  lobby game.lobbies;
  token bytea;
  code bytea;
begin
  if p_seat_id is null then perform game.reject('NOT_MEMBER'); end if;
  select * into strict lobby from game.lobbies where id = (p_command ->> 'lobbyId')::uuid;
  -- The leader must transfer or cancel. Everything except leaving is theirs.
  if (action = 'leave') = (lobby.leader_seat_id = p_seat_id) then perform game.reject('FORBIDDEN'); end if;
  if lobby.status <> 'waiting' then perform game.reject('PHASE_CHANGED'); end if;
  -- Closing or leaving does not depend on the settings, so never block it.
  if action not in ('leave', 'cancel') and (p_command ->> 'settingsVersion')::bigint <> lobby.settings_version
    then perform game.reject('STALE_VERSION'); end if;
  if target = p_seat_id then perform game.reject('INVALID_INPUT'); end if;
  -- The leader's roster is out of date, so make the browser fetch it again.
  if target is not null and not exists (
    select from game.members where lobby_id = lobby.id and seat_id = target)
    then perform game.reject('STALE_VERSION'); end if;

  case action
    when 'replace_settings' then
      if not exists (select from game.zone_schedule(p_command -> 'settings'))
        then perform game.reject('INVALID_INPUT'); end if;
      update game.lobbies set settings = p_command -> 'settings', settings_version = settings_version + 1
        where id = lobby.id;
      update game.members set ready_version = null, ready_fix_at = null where lobby_id = lobby.id;
    when 'rotate_invite' then
      token := game.invite_digest('inviteToken', p_command ->> 'inviteToken');
      code := game.invite_digest('joinCode', p_command ->> 'joinCode');
      update game.lobbies set invite_digest = token, code_digest = code where id = lobby.id;
      -- The current values are revoked by now, so repeating either is refused.
      perform game.refuse_revoked(token, code);
    when 'remove_member' then
      delete from game.members where lobby_id = lobby.id and seat_id = target;
      update game.lobbies set invite_digest = null, code_digest = null where id = lobby.id;
    when 'transfer_leader' then
      update game.lobbies set leader_seat_id = target, invite_digest = null, code_digest = null
        where id = lobby.id;
    when 'leave' then
      delete from game.members where lobby_id = lobby.id and seat_id = p_seat_id;
    when 'cancel' then
      perform game.cancel(lobby.id, p_now, 'LEADER_CANCELLED');
  end case;
  perform game.bind_request('manage_lobby_v1', p_command, lobby.id);
  -- Invites are not part of a snapshot. No effect once cancelled.
  perform game.touch_lobby(lobby.id, p_seat_id, p_now, action <> 'rotate_invite');
  if action = 'leave' then return game.receipt(p_now); end if;
  return game.reply(lobby.id, p_seat_id, p_now);
end $$;

-- Preflight. The whole uncertainty circle must lie inside the first zone.
-- Coordinates are checked and discarded.
create function game.preflight_passes(p_settings jsonb, p_fix jsonb, p_now timestamptz) returns boolean
language plpgsql set search_path = '' as $$
declare
  accuracy constant float8 := (p_fix ->> 'accuracyM')::float8;
  captured constant timestamptz := (p_fix ->> 'capturedAt')::timestamptz;
  lat constant float8 := (p_fix ->> 'lat')::float8;
  lng constant float8 := (p_fix ->> 'lng')::float8;
begin
  return captured between p_now - interval '10 seconds' and p_now + interval '2 seconds'
    and accuracy <= least(15, (p_settings ->> 'catchM')::float8 / 2)
    and accuracy + gis.st_distance(gis.st_point(lng, lat, 4326)::gis.geography, gis.st_point(
      (p_settings #>> '{center,lng}')::float8, (p_settings #>> '{center,lat}')::float8, 4326)::gis.geography)
      <= (p_settings ->> 'startRadiusM')::float8
    and (p_settings -> 'parkOutline' = 'null'
      or coalesce(game.perimeter_margin(p_settings, lat, lng) >= accuracy, false));
end $$;

create function game.set_ready(p_command jsonb, p_seat_id uuid, p_now timestamptz) returns jsonb
language plpgsql set search_path = '' as $$
declare
  lobby game.lobbies;
  player game.members;
  fix constant jsonb := p_command -> 'fix';
  captured constant timestamptz := (fix ->> 'capturedAt')::timestamptz;
  ready constant boolean := (p_command ->> 'ready')::boolean;
begin
  if p_seat_id is null then perform game.reject('NOT_MEMBER'); end if;
  select * into strict lobby from game.lobbies where id = (p_command ->> 'lobbyId')::uuid;
  select * into strict player from game.members where lobby_id = lobby.id and seat_id = p_seat_id;
  if lobby.status <> 'waiting' then perform game.reject('PHASE_CHANGED'); end if;
  if (p_command ->> 'settingsVersion')::bigint <> lobby.settings_version
    then perform game.reject('STALE_VERSION'); end if;

  if not ready then
    -- A cutoff, so a delayed ready request cannot undo this one. An accepted
    -- reading may be stamped up to two seconds ahead.
    update game.members set ready_version = null, ready_fix_at = null,
      withdrawn_at = greatest(p_now, capture_watermark)
      where lobby_id = lobby.id and seat_id = p_seat_id;
  else
    -- Refuse anything older than the last reading. After not ready or a
    -- withdrawal, require a later one.
    if not game.preflight_passes(lobby.settings, fix, p_now) or captured < player.capture_watermark
      or captured <= player.withdrawn_at then perform game.reject('NOT_READY'); end if;
    insert into game.seen_fixes(lobby_id, seat_id, fix_id, expires_at)
      values (lobby.id, p_seat_id, (fix ->> 'fixId')::uuid, p_now + interval '1 minute') on conflict do nothing;
    -- The first receipt counts from now. Capture times must increase, so an
    -- equal one is a known reading whatever its ID. Sending it again, for
    -- example after a settings change, cannot outlive its own capture.
    update game.members set ready_version = lobby.settings_version,
      ready_fix_at = case when found and captured is distinct from player.capture_watermark then p_now
        else greatest(player.ready_fix_at, least(p_now, captured)) end,
      capture_watermark = captured, withdrawn_at = null
      where lobby_id = lobby.id and seat_id = p_seat_id;
  end if;
  perform game.bind_request('set_ready_v1', p_command, lobby.id);
  perform game.touch_lobby(lobby.id, p_seat_id, p_now,
    ready <> (player.ready_version is not distinct from lobby.settings_version));
  return game.reply(lobby.id, p_seat_id, p_now);
end $$;

-- Start validation for W06, which holds the lobby lock.
create function game.ready_to_start(p_lobby_id uuid, p_now timestamptz) returns boolean
language sql stable set search_path = ''
return exists (select from game.lobbies l cross join lateral (
    select count(*) as players, bool_and(coalesce(m.participating and m.ready_version = l.settings_version
      and m.ready_fix_at >= p_now - interval '10 seconds', false)) as ready
    from game.members m where m.lobby_id = l.id) as roster
  where l.id = p_lobby_id and l.status = 'waiting' and roster.ready
    and roster.players between 3 and 20 and (l.settings ->> 'taggerCount')::integer < roster.players);

-- Membership for resume. Results stay readable until they expire.
create function game.find_lobby(p_lobby_id uuid default null) returns table (lobby_id uuid, seat_id uuid)
language sql stable set search_path = ''
begin atomic
  select m.lobby_id, m.seat_id from game.members m join game.lobbies l on l.id = m.lobby_id
  where m.guest_id = game.actor() and l.id = coalesce(p_lobby_id, l.id)
    and (l.status = 'playing' or l.expires_at > clock_timestamp())
    and (m.participating or (p_lobby_id is not null and l.status in ('finished', 'cancelled')));
end;

-- An identical retry returns the original lobby as it is now. Only the guest
-- who left or cancelled can reach that claim, and gets the same bare receipt.
create function game.replay(p_operation text, p_command jsonb) returns jsonb
language plpgsql set search_path = '' as $$
declare
  bound uuid;
  seat uuid;
  ts timestamptz;
begin
  if p_command ->> 'action' in ('leave', 'cancel') then return game.receipt(clock_timestamp()); end if;
  select k.lobby_id into bound from game.request_keys k where k.guest_id = game.actor()
    and k.operation = p_operation and k.request_id = (p_command ->> 'requestId')::uuid;
  select m.seat_id, m.locked_at into seat, ts from game.lock_member(bound) m;
  if not found then perform game.reject('NOT_MEMBER'); end if;
  return game.reply(bound, seat, ts);
end $$;

create function game.run_command(p_operation text, p_input jsonb) returns jsonb
language plpgsql set search_path = '' as $$
declare
  command jsonb;
  retry_ms integer;
  held uuid;
  target uuid;
  seat uuid;
  ts timestamptz;
  claimed text;
  broken text;
begin
  if game.actor() is null then return game.failure('FORBIDDEN'); end if;
  command := game.parse_command(p_operation, p_input);
  if command is null then return game.failure('INVALID_INPUT'); end if;
  retry_ms := game.throttle(p_operation);
  if retry_ms > 0 then return game.failure('RATE_LIMITED', retry_ms); end if;
  if p_operation = 'preview_zones_v1' then return game.preview_zones(command -> 'settings'); end if;

  if p_operation in ('create_lobby_v1', 'join_lobby_v1') then
    -- Serialize by guest first. Lock the current lobby and the invited one in
    -- a fixed order, since two guests could be moving in opposite directions.
    perform game.lock_guest();
    select lobby_id into held from game.members where guest_id = game.actor() and participating;
    if p_operation = 'join_lobby_v1' then target := game.resolve_invite(command); end if;
    perform 1 from game.lobbies where id in (held, target) order by id for update;
    ts := clock_timestamp();
  else
    -- Checks membership before waiting for the lobby and again afterwards.
    select m.seat_id, m.locked_at into seat, ts from game.lock_member((command ->> 'lobbyId')::uuid) m;
    if found then held := (command ->> 'lobbyId')::uuid; end if;
  end if;
  if held is not null then perform game.settle_due(held, ts); end if;

  -- A rejection rolls back this block with its claim. Everything above stays.
  begin
    select decision into claimed
      from game.claim_request(p_operation, (command ->> 'requestId')::uuid, command - 'requestId');
    if claimed = 'REQUEST_CONFLICT' then return game.failure('REQUEST_CONFLICT'); end if;
    if claimed = 'replay' then return game.replay(p_operation, command); end if;
    return case p_operation
      when 'create_lobby_v1' then game.create_lobby(command, ts)
      when 'join_lobby_v1' then game.join_lobby(command, target, ts)
      when 'manage_lobby_v1' then game.manage_lobby(command, seat, ts)
      when 'set_ready_v1' then game.set_ready(command, seat, ts) end;
  exception
    when sqlstate 'HR001' then return game.failure(sqlerrm);
    when unique_violation then
      get stacked diagnostics broken = constraint_name;
      if broken = 'unique_nickname' then return game.failure('NAME_TAKEN'); end if;
      -- Either value may have collided. The leader's browser replaces both.
      if broken in ('lobbies_invite_digest_key', 'lobbies_code_digest_key')
        then return game.failure('INVITE_UNAVAILABLE'); end if;
      raise;
  end;
exception when query_canceled or others then
  -- OTHERS does not include a statement timeout. require_guest refuses deleted
  -- accounts with its own message.
  if sqlstate = '42501' and sqlerrm = 'FORBIDDEN' then return game.failure('FORBIDDEN'); end if;
  -- PostgREST answers 503, which the transport retries. Keep the cause in the
  -- log, but not the message, which can quote names or coordinates.
  raise log '% failed with SQLSTATE %', p_operation, sqlstate;
  raise exception using errcode = 'PT503', message = 'UNAVAILABLE';
end $$;

-- ---------------------------------------------------------------------------
-- Entry points
-- ---------------------------------------------------------------------------
create function game.create_lobby_v1(input jsonb) returns jsonb language sql security definer
  set search_path = '' return game.run_command('create_lobby_v1', input);
create function api.create_lobby_v1(input jsonb) returns jsonb language sql security invoker
  set search_path = '' return game.create_lobby_v1(input);
create function game.join_lobby_v1(input jsonb) returns jsonb language sql security definer
  set search_path = '' return game.run_command('join_lobby_v1', input);
create function api.join_lobby_v1(input jsonb) returns jsonb language sql security invoker
  set search_path = '' return game.join_lobby_v1(input);
create function game.preview_zones_v1(input jsonb) returns jsonb language sql security definer
  set search_path = '' return game.run_command('preview_zones_v1', input);
create function api.preview_zones_v1(input jsonb) returns jsonb language sql security invoker
  set search_path = '' return game.preview_zones_v1(input);
create function game.manage_lobby_v1(input jsonb) returns jsonb language sql security definer
  set search_path = '' return game.run_command('manage_lobby_v1', input);
create function api.manage_lobby_v1(input jsonb) returns jsonb language sql security invoker
  set search_path = '' return game.manage_lobby_v1(input);
create function game.set_ready_v1(input jsonb) returns jsonb language sql security definer
  set search_path = '' return game.run_command('set_ready_v1', input);
create function api.set_ready_v1(input jsonb) returns jsonb language sql security invoker
  set search_path = '' return game.set_ready_v1(input);

set role postgres;
create trigger remember_invite after update on game.lobbies for each row
  when (old.invite_digest is distinct from new.invite_digest or old.code_digest is distinct from new.code_digest
    or old.status is distinct from new.status) execute function game.remember_invite();
revoke create on schema game, api from homierun_engine;
grant execute on function
  game.create_lobby_v1(jsonb), api.create_lobby_v1(jsonb),
  game.join_lobby_v1(jsonb), api.join_lobby_v1(jsonb),
  game.preview_zones_v1(jsonb), api.preview_zones_v1(jsonb),
  game.manage_lobby_v1(jsonb), api.manage_lobby_v1(jsonb),
  game.set_ready_v1(jsonb), api.set_ready_v1(jsonb)
to authenticated;
