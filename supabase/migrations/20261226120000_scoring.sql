-- W09. Heartbeats, GPS intake, scoring, resume and withdrawal. Private
-- functions run as homierun_engine. Everything below the command runner expects
-- the lobby row lock and the time sampled after it. Calls into W05 and W06 sit
-- in PL/pgSQL bodies, which bind at run time.
--
-- Secrecy rule: until the reveal, nothing here may let a role, an outcome or
-- coverage change a reply, an error, the tracking word or the public revision.
-- Response time counts too, so the work for a reading must not depend on them.
-- Whether the reading was accurate and inside when it was judged. Other
-- players' readings use this instead of measuring the park edge again.
alter table game.latest_fixes add column inside boolean not null default false;

grant create on schema game, api to homierun_engine;
set role homierun_engine;

-- ---------------------------------------------------------------------------
-- Input shapes, matching src/contracts/inputs.ts. Null means INVALID_INPUT.
-- ---------------------------------------------------------------------------
create function game.live_uuid(p_value jsonb) returns uuid
language sql immutable set search_path = ''
return case when jsonb_typeof(p_value) = 'string' and p_value #>> '{}' ~
  '^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|0{8}(-0{4}){3}-0{12}|[fF]{8}(-[fF]{4}){3}-[fF]{12})$'
  then (p_value #>> '{}')::uuid end;

create function game.live_number(p_value jsonb, p_min numeric, p_max numeric) returns numeric
language sql immutable set search_path = ''
return case when jsonb_typeof(p_value) = 'number' and p_value::numeric between p_min and p_max
  then p_value::numeric end;

create function game.parse_live(p_operation text, p_input jsonb) returns jsonb
language plpgsql stable set search_path = '' as $$
declare
  allowed text[] := case p_operation when 'sync_v1'
    then array['requestId','lobbyId','knownRevision','roundIndex','fix'] else array['requestId','lobbyId'] end;
  needed text[] := case p_operation when 'sync_v1' then array['requestId','lobbyId','knownRevision','roundIndex']
    when 'resume_v1' then array['requestId'] else array['requestId','lobbyId'] end;
  field text;
  fix jsonb := p_input -> 'fix';
begin
  if p_input is null or jsonb_typeof(p_input) <> 'object' or pg_column_size(p_input) > 4096 then return null; end if;
  if not p_input ?& needed or p_input - allowed <> '{}' then return null; end if;
  if game.live_uuid(p_input -> 'requestId') is null
    or (p_input ? 'lobbyId' and game.live_uuid(p_input -> 'lobbyId') is null) then return null; end if;
  if p_operation <> 'sync_v1' then return p_input; end if;

  foreach field in array array['knownRevision','roundIndex'] loop
    if p_input -> field <> 'null' and (
      game.live_number(p_input -> field, case field when 'roundIndex' then 1 else 0 end,
        case field when 'roundIndex' then 10 else 9007199254740991 end) is null
      or (p_input ->> field)::numeric <> trunc((p_input ->> field)::numeric)) then return null; end if;
  end loop;
  if not p_input ? 'fix' then return p_input; end if;

  if jsonb_typeof(fix) <> 'object' then return null; end if;
  if not fix ?& array['fixId','lat','lng','accuracyM','capturedAt']
    or fix - array['fixId','lat','lng','accuracyM','capturedAt'] <> '{}' then return null; end if;
  if game.live_uuid(fix -> 'fixId') is null
    or game.live_number(fix -> 'lat', -90, 90) is null or game.live_number(fix -> 'lng', -180, 180) is null
    or game.live_number(fix -> 'accuracyM', 0, 1.7976931348623157e308) is null
    -- The casts refuse values too small for float8, which would otherwise fail later.
    or (fix ->> 'lat')::float8 is null or (fix ->> 'lng')::float8 is null
    or (fix ->> 'accuracyM')::float8 <= 0
    or jsonb_typeof(fix -> 'capturedAt') <> 'string' or fix ->> 'capturedAt' !~
      '^[0-9]{4}-[0-9]{2}-[0-9]{2}T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]\.[0-9]{3}Z$'
    or (fix ->> 'capturedAt')::timestamptz is null then return null; end if;
  return p_input;
exception when data_exception then return null; -- Such as 30 February
end $$;

-- ---------------------------------------------------------------------------
-- Command runner. Shape, throttle, access, lock, due transitions, then one
-- action. A structured error is returned normally, so transitions commit.
-- ---------------------------------------------------------------------------

-- A reading less accurate than this cannot support readiness, coverage or scoring.
create function game.fix_limit(p_settings jsonb) returns float8
language sql immutable set search_path = ''
return least(15, (p_settings ->> 'catchM')::float8 / 2);

-- The caller's own GPS state. Never derived from a role, and an outcome counts
-- only once it is public.
create function game.tracking(p_lobby_id uuid, p_seat_id uuid, p_now timestamptz) returns text
language plpgsql stable set search_path = '' as $$
declare
  l game.lobbies;
  player game.members;
  m game.matches;
  fix game.latest_fixes;
begin
  select * into strict l from game.lobbies where id = p_lobby_id;
  select * into strict player from game.members where lobby_id = p_lobby_id and seat_id = p_seat_id;
  if l.status not in ('waiting','playing') then return null; end if;
  if l.status = 'playing' then
    select * into strict m from game.matches where lobby_id = p_lobby_id;
    if m.revealed_at is not null and exists (
      select from game.outcomes o where o.match_id = m.id and o.seat_id = p_seat_id) then return null; end if;
  end if;
  if l.status = 'waiting' then
    -- Only a ready player's readings are used. The cutoff alone does not say
    -- why, since it also follows a plain change of mind about being ready.
    return case when player.ready_version is distinct from l.settings_version then 'off'
      when player.ready_fix_at >= p_now - interval '10 seconds' then 'good' else 'stale' end;
  end if;
  -- Everyone starts ready, so in play only a stop leaves a cutoff in place.
  if player.withdrawn_at is not null then return 'off'; end if;
  if m.phase <> 'active' then return null; end if;
  select * into fix from game.latest_fixes where match_id = m.id and seat_id = p_seat_id;
  if not found then
    -- Allow a moment for the first reading of a round before warning.
    return (select case when p_now - r.starts_at > interval '10 seconds' then 'stale' end
      from game.rounds r where r.match_id = m.id and r.round_index = m.round_index);
  end if;
  return case when fix.captured_at < p_now - interval '10 seconds' then 'stale'
    when fix.accuracy_m > game.fix_limit(l.settings) then 'weak' else 'good' end;
end $$;

-- ---------------------------------------------------------------------------
-- Scoring. One new reading at a time. Outcomes recorded before the reveal stay
-- in protected tables and change nothing else.
-- ---------------------------------------------------------------------------

-- Inside only if the whole uncertainty circle is inside every edge, outside if
-- it is wholly past one. Judge usable readings only. Distances are rounded to a
-- micrometre so that a reading exactly on a threshold is stable.
create function game.zone_side(p_settings jsonb, p_radius_m float8, p_position gis.geography, p_accuracy_m float8)
returns text language plpgsql stable set search_path = '' as $$
declare
  distance_m float8 := round(gis.st_distance(p_position, gis.st_point((p_settings #>> '{center,lng}')::float8,
    (p_settings #>> '{center,lat}')::float8, 4326)::gis.geography)::numeric, 6);
  margin_m float8;
begin
  -- Return before the park check, which only suits positions near the park.
  if distance_m - p_accuracy_m > p_radius_m then return 'outside'; end if;
  if jsonb_typeof(p_settings -> 'parkOutline') = 'object' then
    margin_m := round(game.perimeter_margin(p_settings, gis.st_y(p_position::gis.geometry),
      gis.st_x(p_position::gis.geometry))::numeric, 6);
    if margin_m < -p_accuracy_m then return 'outside'; end if;
    if margin_m is null or margin_m < p_accuracy_m then return 'uncertain'; end if;
  end if;
  return case when distance_m + p_accuracy_m <= p_radius_m then 'inside' else 'uncertain' end;
end $$;

-- Permanent for the match. The primary key keeps an earlier outcome.
create function game.record_outcome(p_match_id uuid, p_seat_id uuid, p_reason text, p_tagger uuid, p_now timestamptz)
returns void language sql set search_path = ''
begin atomic
  insert into game.outcomes(match_id, seat_id, round_index, reason, decided_at, tagger_seat_id)
    select m.id, p_seat_id, m.round_index, p_reason, p_now, p_tagger from game.matches m where m.id = p_match_id;
  delete from game.exit_evidence where match_id = p_match_id and seat_id = p_seat_id;
  delete from game.pair_evidence where match_id = p_match_id and hider_seat_id = p_seat_id;
  -- Before the reveal the position stays, so the player's own tracking looks normal.
  delete from game.latest_fixes f using game.matches m
    where m.id = p_match_id and m.revealed_at is not null and f.match_id = m.id and f.seat_id = p_seat_id;
end;

-- Judge the reading just stored for one seat. True if it eliminated anyone.
create function game.score_fix(p_match_id uuid, p_seat_id uuid, p_settings jsonb, p_now timestamptz)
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
      perform game.record_outcome(p_match_id, hider.seat_id, 'caught', tagger.seat_id, p_now);
      scored := true;
      gone := own_role = 'hider';
    end if;
    -- Otherwise a counterpart has not moved on yet. Keep the first observation.
  end loop;
  return scored;
end $$;

-- Count a usable receipt for the seat, and for the combined stream if it tags.
-- close_coverage judges the tail of the round.
create function game.count_coverage(p_match_id uuid, p_seat_id uuid, p_now timestamptz) returns void
language sql set search_path = ''
begin atomic
  update game.coverage c set round_samples = c.round_samples + 1, last_qualified_at = p_now,
    insufficient = c.insufficient
      or p_now - greatest(c.last_qualified_at, r.starts_at) > interval '30 seconds'
  from game.matches m
  join game.rounds r on r.match_id = m.id and r.round_index = m.round_index
  join game.assignments a on a.match_id = m.id and a.seat_id = p_seat_id
  where m.id = p_match_id and c.match_id = m.id
    and (c.seat_id = p_seat_id or (c.seat_id is null and a.role = 'tagger'));
end;

-- Take the one reading in a heartbeat. The runner has already matched the
-- phase and round. Anything old, repeated or withdrawn is ignored in silence,
-- so a retry is acknowledged without counting twice. True if it was new.
create function game.take_fix(p_lobby_id uuid, p_seat_id uuid, p_fix jsonb, p_now timestamptz) returns boolean
language plpgsql set search_path = '' as $$
declare
  fix_id constant uuid := (p_fix ->> 'fixId')::uuid;
  captured constant timestamptz := (p_fix ->> 'capturedAt')::timestamptz;
  accuracy constant float8 := (p_fix ->> 'accuracyM')::float8;
  place constant gis.geography := gis.st_point((p_fix ->> 'lng')::float8, (p_fix ->> 'lat')::float8, 4326)::gis.geography;
  l game.lobbies;
  player game.members;
  m game.matches;
  usable boolean;
begin
  select * into strict l from game.lobbies where id = p_lobby_id;
  select * into strict player from game.members where lobby_id = p_lobby_id and seat_id = p_seat_id;
  if captured not between p_now - interval '10 seconds' and p_now + interval '2 seconds'
    or captured <= player.capture_watermark or captured <= player.withdrawn_at then return false; end if;
  if l.status = 'waiting' then
    -- Consent in the waiting room comes from getting ready, not from a heartbeat.
    if player.ready_version is distinct from l.settings_version then return false; end if;
  else
    select * into strict m from game.matches where lobby_id = p_lobby_id;
    if captured < (select starts_at from game.rounds where match_id = m.id and round_index = m.round_index)
      or captured >= m.deadline then return false; end if;
    -- A reading taken just before a stop can carry a slightly later time.
    if captured <= player.withdrawn_at + interval '2 seconds' then return false; end if;
    -- Visible spectators no longer share their location.
    if m.revealed_at is not null and exists (
      select from game.outcomes o where o.match_id = m.id and o.seat_id = p_seat_id) then return false; end if;
  end if;
  insert into game.seen_fixes(lobby_id, seat_id, fix_id, expires_at)
    values (p_lobby_id, p_seat_id, fix_id, p_now + interval '1 minute') on conflict do nothing;
  if not found then return false; end if;

  usable := accuracy <= game.fix_limit(l.settings);
  if l.status = 'waiting' then
    -- Keep the preflight fresh and drop the coordinates. A reading that fails
    -- lets the last good one run out after its ten seconds.
    update game.members set capture_watermark = captured, ready_fix_at = case when usable
        and game.zone_side(l.settings, (l.settings ->> 'startRadiusM')::float8, place, accuracy) = 'inside'
        then p_now else ready_fix_at end
      where lobby_id = p_lobby_id and seat_id = p_seat_id;
    return true;
  end if;

  update game.members set capture_watermark = captured, withdrawn_at = null
    where lobby_id = p_lobby_id and seat_id = p_seat_id;
  insert into game.latest_fixes as f (match_id, round_index, seat_id, fix_id, position, accuracy_m, captured_at, received_at)
    values (m.id, m.round_index, p_seat_id, fix_id, place, accuracy, captured, p_now)
    on conflict (match_id, seat_id) do update set round_index = excluded.round_index, fix_id = excluded.fix_id,
      position = excluded.position, accuracy_m = excluded.accuracy_m, captured_at = excluded.captured_at,
      received_at = excluded.received_at;
  if usable then perform game.count_coverage(m.id, p_seat_id, p_now); end if;
  -- Publish an elimination only once roles are public. An early finish
  -- publishes its own revision.
  if game.score_fix(m.id, p_seat_id, l.settings, p_now) and m.revealed_at is not null
    and not game.settle(p_lobby_id, p_now) then
    update game.lobbies set revision = revision + 1 where id = p_lobby_id;
  end if;
  return true;
end $$;

-- Replays never reach this, so a late retry cannot discard readings sent after
-- the player shared again. Position and evidence go now. Coverage keeps its
-- last receipt and the ordinary gap rules apply.
create function game.withdraw(p_lobby_id uuid, p_seat_id uuid, p_now timestamptz) returns void
language plpgsql set search_path = '' as $$
declare was_ready boolean;
begin
  select m.ready_version is not distinct from l.settings_version into strict was_ready
    from game.members m join game.lobbies l on l.id = m.lobby_id
    where m.lobby_id = p_lobby_id and m.seat_id = p_seat_id;
  update game.members set withdrawn_at = greatest(p_now, capture_watermark),
    ready_version = null, ready_fix_at = null
    where lobby_id = p_lobby_id and seat_id = p_seat_id;
  delete from game.latest_fixes f using game.matches m
    where m.lobby_id = p_lobby_id and f.match_id = m.id and f.seat_id = p_seat_id;
  delete from game.exit_evidence e using game.matches m
    where m.lobby_id = p_lobby_id and e.match_id = m.id and e.seat_id = p_seat_id;
  delete from game.pair_evidence e using game.matches m
    where m.lobby_id = p_lobby_id and e.match_id = m.id and p_seat_id in (e.tagger_seat_id, e.hider_seat_id);
  -- Only the waiting roster shows readiness.
  if was_ready then
    update game.lobbies set revision = revision + 1 where id = p_lobby_id and status = 'waiting';
  end if;
end $$;

-- Everything after the lock. Tests call it with a chosen time.
create function game.live_action(p_operation text, p_command jsonb, p_seat_id uuid, p_now timestamptz)
returns jsonb language plpgsql set search_path = '' as $$
declare
  lobby constant uuid := (p_command ->> 'lobbyId')::uuid;
  l game.lobbies;
  claimed text;
  round_index integer;
  signal text;
begin
  select * into strict l from game.lobbies where id = lobby;
  if l.status = 'waiting' and l.expires_at <= p_now then
    perform game.cancel(lobby, p_now, 'EXPIRED');
  else
    perform game.advance(lobby, p_now);
  end if;

  update game.members set heartbeat_at = p_now where lobby_id = lobby and seat_id = p_seat_id;
  -- Any member keeps a waiting lobby open for 30 minutes, two hours at most.
  update game.lobbies set last_active_at = p_now,
    expires_at = least(p_now + interval '30 minutes', created_at + interval '2 hours')
    where id = lobby and status = 'waiting';

  if p_operation = 'sync_v1' then
    select * into strict l from game.lobbies where id = lobby;
    select m.round_index into round_index from game.matches m where m.lobby_id = lobby and m.phase = 'active';
    -- A named round must be the live one. Readings belong to the waiting room
    -- or a named round. Reject others and let the browser fetch fresh state.
    if (p_command ->> 'roundIndex')::numeric::integer <> coalesce(round_index, 0)
      or (p_command ? 'fix' and p_command -> 'roundIndex' = 'null' and l.status <> 'waiting')
      then return game.failure('PHASE_CHANGED'); end if;
    if p_command ? 'fix' and game.take_fix(lobby, p_seat_id, p_command -> 'fix', p_now) and l.status = 'waiting'
      and (p_command #>> '{fix,accuracyM}')::float8 > game.fix_limit(l.settings) then signal := 'weak'; end if;
    return game.reply(lobby, p_seat_id, p_now, coalesce(signal, game.tracking(lobby, p_seat_id, p_now)),
      (p_command ->> 'knownRevision')::numeric::bigint);
  end if;

  -- Stops are never refused, so one with nothing left to withdraw leaves no row
  -- behind. A known request ID still goes through the claim below.
  if p_operation = 'stop_tracking_v1' and exists (select from game.members
      where lobby_id = lobby and seat_id = p_seat_id and withdrawn_at is not null and ready_version is null)
    and not exists (select from game.request_keys where guest_id = game.actor() and operation = p_operation
      and request_id = (p_command ->> 'requestId')::uuid) then
    update game.members set withdrawn_at = greatest(p_now, capture_watermark)
      where lobby_id = lobby and seat_id = p_seat_id;
  elsif p_operation = 'stop_tracking_v1' then
    select c.decision into strict claimed from game.claim_request(p_operation,
      (p_command ->> 'requestId')::uuid, jsonb_build_object('lobbyId', lobby)) c;
    if claimed = 'REQUEST_CONFLICT' then return game.failure('REQUEST_CONFLICT'); end if;
    if claimed = 'new' then
      update game.request_keys set lobby_id = lobby where guest_id = game.actor()
        and operation = p_operation and request_id = (p_command ->> 'requestId')::uuid;
      perform game.withdraw(lobby, p_seat_id, p_now);
    end if;
  end if;
  return game.reply(lobby, p_seat_id, p_now, game.tracking(lobby, p_seat_id, p_now));
end $$;

create function game.run_live(p_operation text, p_input jsonb) returns jsonb
language plpgsql set search_path = '' as $$
declare
  command jsonb;
  lobby uuid;
  delay integer;
  caller record;
begin
  if game.actor() is null then return game.failure('FORBIDDEN'); end if;
  command := game.parse_live(p_operation, p_input);
  if command is null then return game.failure('INVALID_INPUT'); end if;
  -- Always zero for stop_tracking_v1.
  delay := game.throttle(p_operation);
  if delay > 0 then return game.failure('RATE_LIMITED', delay); end if;
  lobby := (command ->> 'lobbyId')::uuid;
  if p_operation = 'resume_v1' then
    select f.lobby_id into lobby from game.find_lobby(lobby) f;
    if not found then return game.failure('NOT_MEMBER'); end if;
  end if;
  select * into caller from game.lock_member(lobby);
  if not found then return game.failure('NOT_MEMBER'); end if;
  return game.live_action(p_operation, command || jsonb_build_object('lobbyId', lobby),
    caller.seat_id, caller.locked_at);
exception when query_canceled or others then
  -- OTHERS does not include a statement timeout.
  -- require_guest refuses unknown and deleted accounts with this message. Any
  -- other missing privilege is a fault in the deployment.
  if sqlstate = '42501' and sqlerrm = 'FORBIDDEN' then return game.failure('FORBIDDEN'); end if;
  -- The browser retries a 5xx. Neither it nor the log sees row contents.
  raise log '% failed with SQLSTATE %', p_operation, sqlstate;
  raise exception using errcode = 'PT503', message = 'UNAVAILABLE';
end $$;

-- ---------------------------------------------------------------------------
-- Entry points
-- ---------------------------------------------------------------------------
create function game.sync_v1(input jsonb) returns jsonb language sql security definer
  set search_path = '' return game.run_live('sync_v1', input);
create function api.sync_v1(input jsonb) returns jsonb language sql security invoker
  set search_path = '' return game.sync_v1(input);
create function game.resume_v1(input jsonb) returns jsonb language sql security definer
  set search_path = '' return game.run_live('resume_v1', input);
create function api.resume_v1(input jsonb) returns jsonb language sql security invoker
  set search_path = '' return game.resume_v1(input);
create function game.stop_tracking_v1(input jsonb) returns jsonb language sql security definer
  set search_path = '' return game.run_live('stop_tracking_v1', input);
create function api.stop_tracking_v1(input jsonb) returns jsonb language sql security invoker
  set search_path = '' return game.stop_tracking_v1(input);

set role postgres;
revoke create on schema game, api from homierun_engine;
revoke all on function
  game.sync_v1(jsonb), api.sync_v1(jsonb),
  game.resume_v1(jsonb), api.resume_v1(jsonb),
  game.stop_tracking_v1(jsonb), api.stop_tracking_v1(jsonb)
from public, anon, authenticated;
grant execute on function
  game.sync_v1(jsonb), api.sync_v1(jsonb),
  game.resume_v1(jsonb), api.resume_v1(jsonb),
  game.stop_tracking_v1(jsonb), api.stop_tracking_v1(jsonb)
to authenticated;
