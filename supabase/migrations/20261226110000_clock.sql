-- W06. Authoritative match clock, sealed assignments and the only snapshot
-- builder. Callers of every private function below hold the lobby row lock and
-- pass the time they sampled after acquiring it. No public function accepts a
-- time. game.advance is the single transition entry point for RPCs and Cron.
grant create on schema game, api to homierun_engine;
set role homierun_engine;

create function game.wire_time(p_at timestamptz) returns text
language sql stable set search_path = ''
return to_char(p_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');

-- List each public setting so an internal key can never reach a client.
create function game.clock_settings(p_settings jsonb) returns jsonb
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
);

-- Null past the final round. GeoJSON options are off so PostGIS never needs
-- to look up the reference system on behalf of the engine.
create function game.clock_zone(p_match_id uuid, p_round_index integer) returns jsonb
language sql stable set search_path = ''
begin atomic
  select jsonb_build_object(
    'radiusM', trim_scale(r.radius_m),
    'boundary', gis.st_asgeojson(r.clipped_zone, 9, 0)::jsonb
  ) from game.rounds r where r.match_id = p_match_id and r.round_index = p_round_index;
end;

create function game.snapshot(p_lobby_id uuid, p_seat_id uuid) returns jsonb
language plpgsql set search_path = '' as $$
declare
  l game.lobbies;
  m game.matches;
  view jsonb;
  names jsonb;
  target integer;
begin
  select * into l from game.lobbies where id = p_lobby_id;
  -- Seat IDs are random, so this order says nothing about roles or outcomes.
  select jsonb_agg(jsonb_build_object('seatId', s.seat_id, 'name', s.nickname) order by s.seat_id)
    into names from game.members s where s.lobby_id = p_lobby_id;
  if l.id is null or not exists (
    select from game.members s where s.lobby_id = p_lobby_id and s.seat_id = p_seat_id
  ) then return null; end if;

  view := jsonb_build_object(
    'lobbyId', l.id, 'selfSeatId', p_seat_id, 'leaderSeatId', l.leader_seat_id,
    'revision', l.revision, 'phase', l.status, 'deadline', null, 'roster', names);
  if l.status = 'cancelled' then return view; end if;

  if l.status = 'waiting' then
    return view || jsonb_build_object(
      'settingsVersion', l.settings_version, 'settings', game.clock_settings(l.settings),
      'roster', (select jsonb_agg(jsonb_build_object('seatId', s.seat_id, 'name', s.nickname,
          'ready', s.ready_version is not distinct from l.settings_version) order by s.seat_id)
        from game.members s where s.lobby_id = l.id));
  end if;

  select * into strict m from game.matches where lobby_id = l.id;
  view := view || jsonb_build_object('matchId', m.id);
  if l.status = 'playing' then
    -- Dispersal and breaks show the zone players are moving towards.
    target := case when m.phase = 'active' then m.round_index else coalesce(m.round_index, 0) + 1 end;
    view := view || jsonb_build_object(
      'settingsVersion', l.settings_version, 'settings', game.clock_settings(l.settings),
      'phase', m.phase, 'deadline', game.wire_time(m.deadline),
      'currentZone', game.clock_zone(m.id, target), 'nextZone', game.clock_zone(m.id, target + 1));
    if m.phase = 'active' then
      view := view || jsonb_build_object('roundIndex', m.round_index);
    end if;
    -- Return before reading assignments, outcomes or coverage.
    if m.revealed_at is null then return view; end if;
    view := view || jsonb_build_object('eligible', not exists (
      select from game.outcomes o where o.match_id = m.id and o.seat_id = p_seat_id));
  else
    view := view || jsonb_build_object('result', case when m.winner = 'incomplete'
      then jsonb_build_object('winner', m.winner, 'reason', m.terminal_reason)
      else jsonb_build_object('winner', m.winner) end);
  end if;

  return view || jsonb_build_object('roster', (
    select jsonb_agg(jsonb_build_object('seatId', s.seat_id, 'name', s.nickname,
        'role', a.role, 'outcome', o.reason) order by s.seat_id)
    from game.assignments a
    join game.members s on s.lobby_id = a.lobby_id and s.seat_id = a.seat_id
    left join game.outcomes o on o.match_id = a.match_id and o.seat_id = a.seat_id
    where a.match_id = m.id));
end $$;

create function game.reply(p_lobby_id uuid, p_seat_id uuid, p_now timestamptz,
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
    'snapshot', case when p_known_revision is distinct from (view ->> 'revision')::bigint then view end);
end $$;

set role postgres;
revoke create on schema game, api from homierun_engine;
