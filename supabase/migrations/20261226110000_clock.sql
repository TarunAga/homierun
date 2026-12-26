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

-- Judge the tail of a round from the last accepted receipt, or the whole round
-- without one. Flags only ever turn on. A null seat is the combined tagger stream.
create function game.close_coverage(p_match_id uuid, p_round_index integer, p_ended_at timestamptz)
returns void language sql set search_path = ''
begin atomic
  update game.coverage c set insufficient = true
  from game.rounds r
  where c.match_id = p_match_id and not c.insufficient
    and r.match_id = p_match_id and r.round_index = p_round_index
    and (c.round_samples = 0 or c.last_qualified_at is null
      or p_ended_at - greatest(c.last_qualified_at, r.starts_at) > interval '30 seconds');
end;

-- Forget positions, evidence and per-round counters at every phase change.
-- Permanent coverage flags and the fix IDs needed for retries survive.
create function game.clock_purge(p_match_id uuid) returns void
language sql set search_path = ''
begin atomic
  delete from game.latest_fixes where match_id = p_match_id;
  delete from game.pair_evidence where match_id = p_match_id;
  delete from game.exit_evidence where match_id = p_match_id;
  update game.coverage set last_qualified_at = null, round_samples = 0 where match_id = p_match_id;
end;

create function game.clock_hiders_left(p_match_id uuid) returns boolean
language sql volatile set search_path = ''
return exists (
  select from game.assignments a where a.match_id = p_match_id and a.role = 'hider'
    and not exists (select from game.outcomes o where o.match_id = a.match_id and o.seat_id = a.seat_id));

-- Terminal cleanup shared by results and cancellation. Members keep read
-- access to their results for 24 hours and may join another lobby at once.
create function game.clock_release(p_lobby_id uuid, p_status text, p_at timestamptz) returns void
language sql set search_path = ''
begin atomic
  update game.rounds set clipped_zone = null
    where match_id = (select m.id from game.matches m where m.lobby_id = p_lobby_id)
      and clipped_zone is not null;
  update game.members set participating = false, ready_version = null, ready_fix_at = null
    where lobby_id = p_lobby_id;
  update game.lobbies set status = p_status, settings = null, invite_digest = null, code_digest = null,
    expires_at = p_at + interval '24 hours' where id = p_lobby_id;
end;

-- Evaluate the result once. Coverage must already be closed up to p_at.
create function game.clock_finish(p_match_id uuid, p_at timestamptz) returns void
language plpgsql set search_path = '' as $$
declare
  result text;
  why text;
  lobby uuid;
begin
  insert into game.outcomes(match_id, seat_id, round_index, reason, decided_at)
    select a.match_id, a.seat_id, m.round_index,
      case when coalesce(c.insufficient, true) then 'unverified' else 'survived' end, p_at
    from game.matches m
    join game.assignments a on a.match_id = m.id and a.role = 'hider'
    left join game.coverage c on c.match_id = a.match_id and c.seat_id = a.seat_id
    where m.id = p_match_id
      and not exists (select from game.outcomes o where o.match_id = a.match_id and o.seat_id = a.seat_id);

  if exists (select from game.outcomes where match_id = p_match_id and reason = 'survived') then
    -- Survival means little if nobody could have been caught.
    if exists (select from game.coverage where match_id = p_match_id and seat_id is null and not insufficient)
      then result := 'hiders';
      else result := 'incomplete'; why := 'TAGGER_COVERAGE';
    end if;
  elsif exists (select from game.outcomes where match_id = p_match_id and reason = 'unverified') then
    result := 'incomplete'; why := 'HIDER_COVERAGE';
  else
    result := 'taggers';
  end if;

  update game.matches set phase = 'finished', deadline = null, center = null, park_outline = null,
    winner = result, terminal_reason = why, revealed_at = coalesce(revealed_at, p_at)
    where id = p_match_id returning lobby_id into lobby;
  perform game.clock_purge(p_match_id);
  perform game.clock_release(lobby, 'finished', p_at);
end $$;

-- Replay each boundary at its persisted time. The next phase owns the exact
-- deadline. Late callers therefore reach the same state as punctual ones, and
-- however many boundaries elapsed, readers see one new public revision.
create function game.advance(p_lobby_id uuid, p_now timestamptz) returns boolean
language plpgsql set search_path = '' as $$
declare
  m game.matches;
  next_at timestamptz;
begin
  select * into m from game.matches where lobby_id = p_lobby_id;
  if not found or m.deadline is null or p_now is null or p_now < m.deadline then return false; end if;

  while m.deadline <= p_now loop
    if m.phase = 'active' then
      perform game.close_coverage(m.id, m.round_index, m.deadline);
      -- The first round to end publishes roles and accumulated outcomes together.
      m.revealed_at := coalesce(m.revealed_at, m.deadline);
      select starts_at into next_at from game.rounds
        where match_id = m.id and round_index = m.round_index + 1;
      if next_at is null or not game.clock_hiders_left(m.id) then
        update game.matches set phase = m.phase, round_index = m.round_index, revealed_at = m.revealed_at
          where id = m.id;
        perform game.clock_finish(m.id, m.deadline);
        exit;
      end if;
      m.phase := 'intermission';
      m.deadline := next_at;
    else
      m.phase := 'active';
      m.round_index := coalesce(m.round_index, 0) + 1;
      select ends_at into strict m.deadline from game.rounds
        where match_id = m.id and round_index = m.round_index;
    end if;
    perform game.clock_purge(m.id);
    update game.matches set phase = m.phase, round_index = m.round_index,
      deadline = m.deadline, revealed_at = m.revealed_at where id = m.id;
  end loop;

  update game.lobbies set revision = revision + 1 where id = p_lobby_id;
  return true;
end $$;

-- Call after advance and after recording outcomes. Deliberately silent before
-- the reveal, so eliminating every hider early changes nothing observable.
create function game.settle(p_lobby_id uuid, p_now timestamptz) returns boolean
language plpgsql set search_path = '' as $$
declare m game.matches;
begin
  select * into m from game.matches where lobby_id = p_lobby_id;
  if not found or m.deadline is null or m.revealed_at is null
    or game.clock_hiders_left(m.id) then return false; end if;
  if m.phase = 'active' then
    perform game.close_coverage(m.id, m.round_index, p_now);
  end if;
  perform game.clock_finish(m.id, p_now);
  update game.lobbies set revision = revision + 1 where id = p_lobby_id;
  return true;
end $$;

-- Call after advance, so a match whose final deadline passed keeps its result.
create function game.cancel(p_lobby_id uuid, p_now timestamptz, p_reason text) returns void
language plpgsql set search_path = '' as $$
declare match_id uuid;
begin
  if not exists (select from game.lobbies where id = p_lobby_id and status in ('waiting','playing'))
    then return; end if;
  update game.matches m set phase = 'cancelled', deadline = null, center = null, park_outline = null,
    terminal_reason = p_reason where m.lobby_id = p_lobby_id returning m.id into match_id;
  perform game.clock_purge(match_id);
  perform game.clock_release(p_lobby_id, 'cancelled', p_now);
  update game.lobbies set revision = revision + 1 where id = p_lobby_id;
end $$;

-- Freeze the locked waiting lobby into a match. Raise HR000 with a public
-- error code to undo everything done in the caller's block.
create function game.clock_start(p_lobby_id uuid, p_now timestamptz) returns void
language plpgsql set search_path = '' as $$
declare
  config jsonb;
  -- Clients see milliseconds. Keep every deadline exactly representable.
  anchor timestamptz := date_trunc('milliseconds', p_now);
  match uuid := gen_random_uuid();
  players integer;
  taggers integer;
  planned integer;
begin
  select settings into strict config from game.lobbies where id = p_lobby_id;
  select count(*) into players from game.members where lobby_id = p_lobby_id;
  taggers := (config ->> 'taggerCount')::integer;
  if game.ready_to_start(p_lobby_id, p_now) is not true
    or players not between 3 and 20 or taggers not between 1 and players - 1 then
    raise exception using errcode = 'HR000', message = 'NOT_READY';
  end if;

  insert into game.matches(id, lobby_id, ruleset_version, center, park_outline, anchor_at, phase, deadline)
    values (match, p_lobby_id, 'v1',
      gis.st_setsrid(gis.st_makepoint((config #>> '{center,lng}')::float8,
        (config #>> '{center,lat}')::float8), 4326)::gis.geography,
      case when jsonb_typeof(config -> 'parkOutline') = 'object' then
        gis.st_setsrid(gis.st_geomfromgeojson(config ->> 'parkOutline'), 4326) end,
      anchor, 'dispersal', anchor);
  insert into game.rounds(match_id, round_index, starts_at, ends_at, radius_m, clipped_zone, break_seconds)
    select match, z.round_index, anchor + make_interval(secs => z.starts_offset_s),
      anchor + make_interval(secs => z.ends_offset_s), z.radius_m, z.clipped_zone, z.break_seconds
    from game.zone_schedule(config) z;
  get diagnostics planned = row_count;
  if planned = 0 or planned <> jsonb_array_length(config -> 'roundSeconds') then
    raise exception using errcode = 'HR000', message = 'INVALID_INPUT';
  end if;
  update game.matches set deadline = (select starts_at from game.rounds r
    where r.match_id = match and r.round_index = 1) where id = match;
  -- Validate the sequence here, as the engine and inside the caller's handler.
  -- At commit it would run as the API role, which cannot read these tables.
  set constraints game.valid_schedule, game.current_round immediate;
  set constraints game.valid_schedule, game.current_round deferred;

  -- gen_random_uuid draws from the server's strong random source.
  insert into game.assignments(match_id, lobby_id, seat_id, role)
    select match, p_lobby_id, shuffled.seat_id,
      case when row_number() over (order by shuffled.key) <= taggers then 'tagger' else 'hider' end
    from (select s.seat_id, gen_random_uuid() as key
          from game.members s where s.lobby_id = p_lobby_id) shuffled;
  insert into game.coverage(match_id, seat_id)
    select match, seat_id from game.assignments where match_id = match
    union all select match, null;

  update game.members set ready_version = null, ready_fix_at = null where lobby_id = p_lobby_id;
  update game.lobbies set status = 'playing', invite_digest = null, code_digest = null,
    revision = revision + 1, last_active_at = p_now,
    expires_at = (select max(ends_at) from game.rounds where match_id = match) + interval '24 hours'
    where id = p_lobby_id;
end $$;

create function game.start_match_v1(input jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  uuid_format constant text := '^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$';
  lobby uuid;
  version numeric;
  expected numeric;
  delay integer;
  caller record;
  l game.lobbies;
  claim record;
begin
  -- Separate statements, so no cast runs before its type check.
  if input is null or jsonb_typeof(input) <> 'object' then return game.failure('INVALID_INPUT'); end if;
  if (select count(*) from jsonb_object_keys(input)) <> 4
    or not input ?& array['requestId','lobbyId','settingsVersion','expectedRevision']
    or jsonb_typeof(input -> 'requestId') <> 'string' or input ->> 'requestId' !~ uuid_format
    or jsonb_typeof(input -> 'lobbyId') <> 'string' or input ->> 'lobbyId' !~ uuid_format
    or jsonb_typeof(input -> 'settingsVersion') <> 'number'
    or jsonb_typeof(input -> 'expectedRevision') <> 'number'
    then return game.failure('INVALID_INPUT'); end if;
  lobby := (input ->> 'lobbyId')::uuid;
  version := (input ->> 'settingsVersion')::numeric;
  expected := (input ->> 'expectedRevision')::numeric;
  if version <> trunc(version) or version not between 0 and 2147483647
    or expected <> trunc(expected) or expected not between 0 and 9007199254740991
    then return game.failure('INVALID_INPUT'); end if;

  delay := game.throttle('start_match_v1');
  if delay > 0 then return game.failure('RATE_LIMITED', delay); end if;

  select * into caller from game.lock_member(lobby);
  if not found then return game.failure('NOT_MEMBER'); end if;
  -- Outside the block below: due transitions survive a rejected command.
  perform game.advance(lobby, caller.locked_at);
  if not caller.is_leader then return game.failure('FORBIDDEN'); end if;
  select * into strict l from game.lobbies where id = lobby;
  if l.status = 'waiting' and l.expires_at <= caller.locked_at then
    return game.failure('NOT_MEMBER');
  end if;

  begin
    select * into strict claim from game.claim_request('start_match_v1', (input ->> 'requestId')::uuid,
      jsonb_build_object('lobbyId', lobby, 'settingsVersion', version::integer,
        'expectedRevision', expected::bigint));
    if claim.decision = 'new' then
      if l.status <> 'waiting' then
        raise exception using errcode = 'HR000', message = 'PHASE_CHANGED';
      elsif l.settings_version <> version or l.revision <> expected then
        raise exception using errcode = 'HR000', message = 'STALE_VERSION';
      end if;
      perform game.clock_start(lobby, caller.locked_at);
      update game.request_keys set lobby_id = lobby
        where guest_id = game.actor() and operation = 'start_match_v1'
          and request_id = (input ->> 'requestId')::uuid;
    elsif claim.decision <> 'replay' then
      return game.failure('REQUEST_CONFLICT');
    end if;
  exception when sqlstate 'HR000' then
    return game.failure(sqlerrm);
  end;
  -- A replay lands here too and reads whatever the match has become.
  return game.reply(lobby, caller.seat_id, caller.locked_at);
exception
  when others then
    -- require_guest refuses unknown and deleted accounts with this message. Any
    -- other missing privilege is a fault in the deployment.
    if sqlstate = '42501' and sqlerrm = 'FORBIDDEN' then return game.failure('FORBIDDEN'); end if;
    -- The browser retries a 5xx. Neither it nor the log sees row contents.
    raise log 'start_match_v1 failed with SQLSTATE %', sqlstate;
    raise exception using errcode = 'PT500', message = 'UNAVAILABLE';
end $$;

create function api.start_match_v1(input jsonb) returns jsonb
language sql security invoker set search_path = ''
return game.start_match_v1(input);

set role postgres;
revoke create on schema game, api from homierun_engine;
revoke all on function game.start_match_v1(jsonb), api.start_match_v1(jsonb) from public, anon, authenticated;
grant execute on function game.start_match_v1(jsonb), api.start_match_v1(jsonb) to authenticated;
