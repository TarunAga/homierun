-- Mystery boxes, an optional rule. Without them in the settings, every reply
-- and every decision stays as it was.
--
-- Secrecy rule: until the reveal a reply says only whether the caller holds a
-- box, which follows from the caller's own position alone.

-- One row for each player who collected a box. It holds no position and not
-- when it was collected, and it goes with the lobby.
create table game.boxes (
  match_id uuid not null,
  seat_id uuid not null,
  power text not null check (power in ('shield','danger','sonar')),
  used_at timestamptz,
  used_on uuid,
  safe_until timestamptz,
  -- The last sonar pulse, numbered through the whole match, and what it found.
  pulse integer check (pulse > 0),
  band integer check (band in (50,100,200)),
  primary key (match_id,seat_id),
  foreign key (match_id,seat_id) references game.assignments on delete cascade,
  foreign key (match_id,used_on) references game.assignments on delete cascade,
  check ((used_at is null) = (used_on is null) and (used_at is null) = (safe_until is null)),
  check (power = 'shield' or used_at is null),
  check (power = 'sonar' or pulse is null),
  check (pulse is not null or band is null)
);
create index shields_used on game.boxes(match_id,used_on) where used_on is not null;
revoke all on game.boxes from public, anon, authenticated;
alter table game.boxes enable row level security;
alter table game.boxes force row level security;
create policy engine_access on game.boxes to homierun_engine using (true) with check (true);
grant select, insert, update, delete on game.boxes to homierun_engine;

grant create on schema game to homierun_engine;
set role homierun_engine;

-- How close a reading must be to collect a box.
create function game.box_reach_m() returns float8 language sql immutable set search_path = '' return 20;

create function game.collect_box(p_match_id uuid, p_seat_id uuid, p_settings jsonb,
  p_position gis.geography) returns void
language plpgsql set search_path = '' as $$
-- Drawn for everyone, so that a tagger costs no less work than a hider.
declare gift constant text := case when random() < 0.5 then 'shield' else 'danger' end;
begin
  insert into game.boxes(match_id, seat_id, power)
    select a.match_id, a.seat_id, case a.role when 'tagger' then 'sonar' else gift end
    from game.assignments a
    where a.match_id = p_match_id and a.seat_id = p_seat_id and exists (
      select from jsonb_array_elements(p_settings -> 'mysteryBoxes') b(value)
      where gis.st_dwithin(p_position, gis.st_point((b.value ->> 'lng')::float8,
        (b.value ->> 'lat')::float8, 4326)::gis.geography, game.box_reach_m()))
    on conflict do nothing;
end $$;

create function game.box_safe(p_match_id uuid, p_seat_id uuid, p_now timestamptz) returns boolean
language sql stable set search_path = ''
return exists (select from game.boxes b
  where b.match_id = p_match_id and b.seat_id = p_seat_id and b.safe_until > p_now);

-- True if a shield took the catch. The evidence goes, and none is collected
-- during the safe time, so a new catch starts from nothing after it.
create function game.use_shield(p_match_id uuid, p_hider uuid, p_tagger uuid, p_now timestamptz) returns boolean
language plpgsql set search_path = '' as $$
begin
  update game.boxes set used_at = p_now, used_on = p_tagger, safe_until = p_now + interval '30 seconds'
    where match_id = p_match_id and seat_id = p_hider and power = 'shield' and used_at is null;
  if not found then return false; end if;
  delete from game.pair_evidence where match_id = p_match_id and hider_seat_id = p_hider;
  return true;
end $$;

-- The caller's own box and nothing about anybody else's, except a shield that
-- just stopped the caller. Holds the lobby lock like every reply.
create function game.box_view(p_lobby_id uuid, p_seat_id uuid, p_now timestamptz) returns jsonb
language plpgsql set search_path = '' as $$
declare
  config jsonb;
  m game.matches;
  box game.boxes;
  mine game.latest_fixes;
  limit_m float8;
  since float8;
  due integer;
  near boolean := false;
  distance_m float8;
  view jsonb;
begin
  select settings into strict config from game.lobbies where id = p_lobby_id;
  select * into strict m from game.matches where lobby_id = p_lobby_id;
  select * into box from game.boxes where match_id = m.id and seat_id = p_seat_id;
  -- Return before reading roles, outcomes or what is inside.
  if m.revealed_at is null then
    return jsonb_build_object('own', jsonb_build_object('state', case when box.seat_id is null then 'none' else 'held' end));
  end if;

  view := jsonb_build_object('state', 'none');
  if box.seat_id is not null and not exists (
    select from game.outcomes o where o.match_id = m.id and o.seat_id = p_seat_id) then
    limit_m := game.fix_limit(config);
    select * into mine from game.latest_fixes f where f.match_id = m.id and f.seat_id = p_seat_id
      and f.captured_at >= p_now - interval '10 seconds' and f.accuracy_m <= limit_m;
    if box.power = 'shield' then
      view := jsonb_build_object('usedOn', box.used_on, 'safeUntil', game.wire_time(box.safe_until));
    elsif box.power = 'danger' then
      near := mine.seat_id is not null and exists (
        select from game.latest_fixes f join game.assignments a on a.match_id = f.match_id and a.seat_id = f.seat_id
        where f.match_id = m.id and a.role = 'tagger'
          and f.captured_at >= p_now - interval '10 seconds' and f.accuracy_m <= limit_m
          and gis.st_dwithin(f.position, mine.position, (config ->> 'catchM')::float8 + 50));
      view := jsonb_build_object('near', near);
    else
      if m.phase = 'active' and mine.seat_id is not null then
        select extract(epoch from p_now - r.starts_at) into strict since from game.rounds r
          where r.match_id = m.id and r.round_index = m.round_index;
        -- A round lasts 15 minutes at most, so 20 numbers for each are enough.
        due := case when since >= 30 then m.round_index * 20 + floor((since - 30) / 60)::integer end;
        if due > coalesce(box.pulse, 0) then
          -- A hider who is out has no position any more.
          select min(gis.st_distance(f.position, mine.position)) into distance_m
            from game.latest_fixes f join game.assignments a on a.match_id = f.match_id and a.seat_id = f.seat_id
            where f.match_id = m.id and a.role = 'hider'
              and f.captured_at >= p_now - interval '10 seconds' and f.accuracy_m <= limit_m;
          update game.boxes set pulse = due, band = case when distance_m <= 50 then 50
              when distance_m <= 100 then 100 when distance_m <= 200 then 200 end
            where match_id = m.id and seat_id = p_seat_id returning * into box;
        end if;
      end if;
      -- An answer from an earlier round says nothing about this one.
      if box.pulse < m.round_index * 20 then box.pulse := null; box.band := null; end if;
      view := jsonb_build_object('pulse', box.pulse, 'withinM', box.band);
    end if;
    view := jsonb_build_object('state', 'open', 'power', box.power) || view;
  end if;

  return jsonb_build_object('own', view) || coalesce((
    select jsonb_build_object('blockedBy', jsonb_agg(jsonb_build_object('seatId', b.seat_id,
      'safeUntil', game.wire_time(b.safe_until)) order by b.safe_until desc, b.seat_id))
    from game.boxes b where b.match_id = m.id and b.used_on = p_seat_id and b.safe_until > p_now
      and not exists (select from game.outcomes o where o.match_id = b.match_id and o.seat_id = b.seat_id)
    having count(*) > 0), '{}');
end $$;

-- The four functions below repeat their first version. Only the lines about
-- boxes are new.
create or replace function game.normalize_settings(p_settings jsonb) returns jsonb
language plpgsql stable set search_path = '' set extra_float_digits = 1 as $$
declare
  settings jsonb;
  start_mm float8;
  outline jsonb := coalesce(p_settings -> 'parkOutline', 'null');
  rounds jsonb := p_settings -> 'roundSeconds';
  breaks jsonb := p_settings -> 'breakSeconds';
  boxes jsonb := p_settings -> 'mysteryBoxes';
  total integer;
  active bigint;
begin
  if not game.has_keys(p_settings,
      '{center,startRadiusM,shrinkPct,catchM,taggerCount,roundSeconds}',
      '{parkOutline,dispersalSeconds,breakSeconds,mysteryBoxes}')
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
  if boxes is null then return settings; end if;

  -- The reveal opens boxes, so a game that ends there has no use for them.
  if jsonb_typeof(boxes) <> 'array' or jsonb_array_length(boxes) not between 1 and 10 or total < 2
    or exists (select from jsonb_array_elements(boxes) b(value) where not game.has_keys(b.value, '{lat,lng}'))
    then return null; end if;
  select jsonb_agg(jsonb_build_object('lat', game.wire_number(value -> 'lat', -90, 90),
      'lng', game.wire_number(value -> 'lng', -180, 180)) order by n)
    into boxes from jsonb_array_elements(boxes) with ordinality as b(value, n);
  if jsonb_strip_nulls(boxes) <> boxes or exists (select from jsonb_array_elements(boxes) b(value)
    where game.zone_side(settings, (settings ->> 'startRadiusM')::float8, gis.st_point((b.value ->> 'lng')::float8,
      (b.value ->> 'lat')::float8, 4326)::gis.geography, game.box_reach_m()) <> 'inside') then return null; end if;
  return settings || jsonb_build_object('mysteryBoxes', boxes);
exception when internal_error or data_exception then return null;
end $$;

create or replace function game.clock_settings(p_settings jsonb) returns jsonb
language sql immutable set search_path = ''
return jsonb_build_object(
  'center', jsonb_build_object('lat', p_settings #> '{center,lat}', 'lng', p_settings #> '{center,lng}'),
  'startRadiusM', p_settings -> 'startRadiusM',
  'parkOutline', case when jsonb_typeof(p_settings -> 'parkOutline') = 'object' then
    jsonb_build_object('type', 'Polygon', 'coordinates', p_settings #> '{parkOutline,coordinates}') end,
  'shrinkPct', p_settings -> 'shrinkPct',
  'catchM', p_settings -> 'catchM',
  'taggerCount', p_settings -> 'taggerCount',
  'roundSeconds', p_settings -> 'roundSeconds',
  'dispersalSeconds', p_settings -> 'dispersalSeconds',
  'breakSeconds', p_settings -> 'breakSeconds'
) || case when p_settings ? 'mysteryBoxes'
  then jsonb_build_object('mysteryBoxes', p_settings -> 'mysteryBoxes') else '{}' end;

create or replace function game.reply(p_lobby_id uuid, p_seat_id uuid, p_now timestamptz,
  p_tracking text default null, p_known_revision bigint default null) returns jsonb
language plpgsql set search_path = '' as $$
declare view jsonb := game.snapshot(p_lobby_id, p_seat_id);
begin
  if view is null or p_tracking not in ('good','weak','stale','off') then
    raise invalid_parameter_value using message = 'INVALID_INPUT';
  end if;
  return jsonb_build_object(
    'ok', true,
    'serverNow', game.wire_time(p_now),
    'deadline', view -> 'deadline',
    'revision', view -> 'revision',
    'tracking', case when view ->> 'phase' not in ('finished','cancelled') then p_tracking end,
    'snapshot', case when p_known_revision is distinct from (view ->> 'revision')::bigint then view end)
    || case when view ->> 'phase' in ('dispersal','active','intermission') and view -> 'settings' ? 'mysteryBoxes'
      then jsonb_build_object('boxes', game.box_view(p_lobby_id, p_seat_id, p_now)) else '{}' end;
end $$;

create or replace function game.score_fix(p_match_id uuid, p_seat_id uuid, p_settings jsonb, p_now timestamptz)
returns boolean language plpgsql set search_path = '' as $$
declare
  catch_m constant float8 := (p_settings ->> 'catchM')::float8;
  limit_m constant float8 := game.fix_limit(p_settings);
  zone game.rounds;
  mine game.latest_fixes;
  own_role text;
  side text;
  first_exit game.exit_evidence;
  rival record;
  proof game.pair_evidence;
  tagger game.latest_fixes;
  hider game.latest_fixes;
  other game.latest_fixes;
  gone boolean;
  sealed boolean;
  scored boolean := false;
begin
  select role into strict own_role from game.assignments where match_id = p_match_id and seat_id = p_seat_id;
  select r.* into strict zone from game.rounds r join game.matches m on m.id = r.match_id and m.round_index = r.round_index
    where m.id = p_match_id;
  select * into strict mine from game.latest_fixes where match_id = p_match_id and seat_id = p_seat_id;
  -- A hidden elimination skips only the evidence, never the measuring.
  gone := exists (select from game.outcomes where match_id = p_match_id and seat_id = p_seat_id);
  select revealed_at is null into strict sealed from game.matches where id = p_match_id;
  side := case when mine.accuracy_m <= limit_m
    then game.zone_side(p_settings, zone.radius_m, mine.position, mine.accuracy_m) else 'unusable' end;
  update game.latest_fixes set inside = (side = 'inside') where match_id = p_match_id and seat_id = p_seat_id;
  -- Before anything that knows an outcome, so that everyone collects alike.
  if sealed and mine.accuracy_m <= limit_m and p_settings ? 'mysteryBoxes' then
    perform game.collect_box(p_match_id, p_seat_id, p_settings, mine.position);
  end if;

  -- Exits come first. Two outside readings in a row, 2 to 10 seconds apart.
  if own_role = 'hider' and not gone then
    if side <> 'outside' then
      delete from game.exit_evidence where match_id = p_match_id and seat_id = p_seat_id;
    else
      select * into first_exit from game.exit_evidence where match_id = p_match_id and seat_id = p_seat_id;
      if found and first_exit.expires_at >= p_now and mine.captured_at - first_exit.captured_at <= interval '10 seconds' then
        if mine.captured_at - first_exit.captured_at >= interval '2 seconds' then
          perform game.record_outcome(p_match_id, p_seat_id, 'disqualified', null, p_now);
          return true;
        end if;
        -- Too close together to count. Keep waiting from the first one.
      else
        insert into game.exit_evidence as e (match_id, round_index, seat_id, fix_id, captured_at, expires_at)
          values (p_match_id, zone.round_index, p_seat_id, mine.fix_id, mine.captured_at, p_now + interval '10 seconds')
          on conflict (match_id, seat_id) do update set round_index = excluded.round_index, fix_id = excluded.fix_id,
            captured_at = excluded.captured_at, expires_at = excluded.expires_at;
      end if;
    end if;
  end if;
  if side <> 'inside' then
    delete from game.pair_evidence where match_id = p_match_id and p_seat_id in (tagger_seat_id, hider_seat_id);
    return false;
  end if;

  -- Seat order makes the lowest tagger win when several qualify at once. While
  -- roles are secret every seat gets the same look, whoever is asking.
  for rival in
    select a.seat_id, a.role <> own_role and not exists (select from game.outcomes o
        where o.match_id = a.match_id and o.seat_id = a.seat_id) as live
      from game.assignments a where a.match_id = p_match_id and a.seat_id <> p_seat_id
    order by a.seat_id
  loop
    continue when not sealed and (gone or not rival.live);
    select * into other from game.latest_fixes where match_id = p_match_id and seat_id = rival.seat_id;
    if own_role = 'tagger' then tagger := mine; hider := other; else hider := mine; tagger := other; end if;
    if not found or not other.inside or least(mine.captured_at, other.captured_at) < p_now - interval '10 seconds'
      or not gis.st_dwithin(mine.position, other.position, catch_m) or gone or not rival.live
      or (not sealed and game.box_safe(p_match_id, hider.seat_id, p_now))
    then
      delete from game.pair_evidence where match_id = p_match_id
        and tagger_seat_id = case own_role when 'tagger' then p_seat_id else rival.seat_id end
        and hider_seat_id = case own_role when 'tagger' then rival.seat_id else p_seat_id end;
      continue;
    end if;
    -- Captures over 5 s apart cannot be compared, but do not show the players
    -- separated either. Keep any first observation and wait for the slower phone.
    if greatest(tagger.captured_at, hider.captured_at) - least(tagger.captured_at, hider.captured_at) > interval '5 seconds' then
      continue;
    end if;

    select * into proof from game.pair_evidence where match_id = p_match_id
      and tagger_seat_id = tagger.seat_id and hider_seat_id = hider.seat_id;
    if not found or proof.expires_at < p_now
      or greatest(tagger.captured_at - proof.tagger_captured_at, hider.captured_at - proof.hider_captured_at) > interval '10 seconds' then
      insert into game.pair_evidence(match_id, round_index, tagger_seat_id, hider_seat_id, tagger_fix_id, hider_fix_id,
          tagger_captured_at, hider_captured_at, expires_at)
        values (p_match_id, zone.round_index, tagger.seat_id, hider.seat_id, tagger.fix_id, hider.fix_id,
          tagger.captured_at, hider.captured_at, p_now + interval '10 seconds')
        on conflict (match_id, tagger_seat_id, hider_seat_id) do update set round_index = excluded.round_index,
          tagger_fix_id = excluded.tagger_fix_id, hider_fix_id = excluded.hider_fix_id,
          tagger_captured_at = excluded.tagger_captured_at, hider_captured_at = excluded.hider_captured_at,
          expires_at = excluded.expires_at;
    elsif proof.tagger_fix_id <> tagger.fix_id and proof.hider_fix_id <> hider.fix_id
      and tagger.captured_at - proof.tagger_captured_at >= interval '2 seconds'
      and hider.captured_at - proof.hider_captured_at >= interval '2 seconds' then
      if not sealed and game.use_shield(p_match_id, hider.seat_id, tagger.seat_id, p_now) then continue; end if;
      perform game.record_outcome(p_match_id, hider.seat_id, 'caught', tagger.seat_id, p_now);
      scored := true;
      gone := own_role = 'hider';
    end if;
    -- Otherwise a counterpart has not moved on yet. Keep the first observation.
  end loop;
  return scored;
end $$;

set role postgres;
revoke create on schema game from homierun_engine;
