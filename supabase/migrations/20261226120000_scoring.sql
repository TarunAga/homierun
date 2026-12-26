-- W09. Heartbeats, GPS intake, scoring, resume and withdrawal. Private
-- functions run as homierun_engine. Everything below the command runner expects
-- the lobby row lock and the time sampled after it. Calls into W05 and W06 sit
-- in PL/pgSQL bodies, which bind at run time.
--
-- Secrecy rule: until the reveal, nothing here may let a role, an outcome or
-- coverage change a reply, an error, the tracking word or the public revision.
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
  if player.withdrawn_at is not null then return 'off'; end if;
  if l.status = 'waiting' then
    return case when player.ready_version = l.settings_version then
      case when player.ready_fix_at >= p_now - interval '10 seconds' then 'good' else 'stale' end end;
  end if;
  if m.phase <> 'active' then return null; end if;
  select * into fix from game.latest_fixes where match_id = m.id and seat_id = p_seat_id;
  if not found then
    -- Allow a moment for the first reading of a round before warning.
    return (select case when p_now - r.starts_at > interval '10 seconds' then 'stale' end
      from game.rounds r where r.match_id = m.id and r.round_index = m.round_index);
  end if;
  return case when fix.captured_at < p_now - interval '10 seconds' then 'stale'
    when fix.accuracy_m > least(15, (l.settings ->> 'catchM')::float8 / 2) then 'weak' else 'good' end;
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

  if p_operation = 'stop_tracking_v1' then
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
exception when others then
  -- require_guest refuses unknown and deleted accounts with this message. Any
  -- other missing privilege is a fault in the deployment.
  if sqlstate = '42501' and sqlerrm = 'FORBIDDEN' then return game.failure('FORBIDDEN'); end if;
  -- The browser retries a 5xx. Neither it nor the log sees row contents.
  raise log '% failed with SQLSTATE %', p_operation, sqlstate;
  raise exception using errcode = 'PT500', message = 'UNAVAILABLE';
end $$;

-- ---------------------------------------------------------------------------
-- Entry points
-- ---------------------------------------------------------------------------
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
  game.resume_v1(jsonb), api.resume_v1(jsonb),
  game.stop_tracking_v1(jsonb), api.stop_tracking_v1(jsonb)
from public, anon, authenticated;
grant execute on function
  game.resume_v1(jsonb), api.resume_v1(jsonb),
  game.stop_tracking_v1(jsonb), api.stop_tracking_v1(jsonb)
to authenticated;
