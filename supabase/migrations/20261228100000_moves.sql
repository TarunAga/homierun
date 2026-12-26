-- Snitching and taunts, two optional rules. Without them in the settings, every
-- reply and every decision stays as it was.
--
-- Secrecy rule: before the reveal there is nothing to see, press or store.

-- One chance for each hider. It is open while there is no answer and no outcome.
create table game.snitches (
  match_id uuid not null,
  seat_id uuid not null,
  tagger_seat_id uuid not null,
  offer_until timestamptz not null,
  answered_at timestamptz,
  -- The hider who was given away. Only the tagger who made the catch hears the name.
  target_seat_id uuid check (target_seat_id <> seat_id),
  primary key (match_id,seat_id),
  foreign key (match_id,seat_id) references game.assignments on delete cascade,
  foreign key (match_id,tagger_seat_id) references game.assignments on delete cascade,
  foreign key (match_id,target_seat_id) references game.assignments on delete cascade,
  check ((answered_at is null) = (target_seat_id is null))
);
create index snitch_taggers on game.snitches(match_id,tagger_seat_id);
create index snitch_targets on game.snitches(match_id,target_seat_id) where target_seat_id is not null;

create table game.taunts (
  match_id uuid not null,
  round_index integer not null,
  seat_id uuid not null,
  -- When the shield is earned. Null if the game ends first.
  shield_at timestamptz,
  used_on uuid,
  safe_until timestamptz,
  primary key (match_id,seat_id,round_index),
  foreign key (match_id,round_index) references game.rounds on delete cascade,
  foreign key (match_id,seat_id) references game.assignments on delete cascade,
  foreign key (match_id,used_on) references game.assignments on delete cascade,
  check ((used_on is null) = (safe_until is null))
);
create index taunts_round on game.taunts(match_id,round_index);
create index taunts_used on game.taunts(match_id,used_on) where used_on is not null;

-- What a tagger may read about a hider. No coordinates. Gone with the round.
create table game.clues (
  match_id uuid not null,
  to_seat_id uuid not null,
  about_seat_id uuid not null,
  kind text not null check (kind in ('snitch','taunt')),
  sound text check (sound in ('laugh','chicken','slow')),
  direction text check (direction in
    ('north','northeast','east','southeast','south','southwest','west','northwest')),
  about_m integer check (about_m >= 20 and about_m % 20 = 0),
  shown_until timestamptz not null,
  primary key (match_id,to_seat_id,about_seat_id,kind),
  foreign key (match_id,to_seat_id) references game.assignments on delete cascade,
  foreign key (match_id,about_seat_id) references game.assignments on delete cascade,
  check ((direction is null) = (about_m is null)),
  check ((kind = 'taunt') = (sound is not null))
);
create index clues_about on game.clues(match_id,about_seat_id);

do $$
declare name text;
begin
  foreach name in array array['snitches','taunts','clues'] loop
    execute format('revoke all on game.%I from public, anon, authenticated', name);
    execute format('alter table game.%I enable row level security', name);
    execute format('alter table game.%I force row level security', name);
    execute format('create policy engine_access on game.%I to homierun_engine using (true) with check (true)', name);
    execute format('grant select, insert, update, delete on game.%I to homierun_engine', name);
  end loop;
end $$;

grant create on schema game, api to homierun_engine;
set role homierun_engine;

create function game.is_out(p_match_id uuid, p_seat_id uuid) returns boolean
language sql stable set search_path = ''
return exists (select from game.outcomes o where o.match_id = p_match_id and o.seat_id = p_seat_id);

-- Hiders still in play who are not waiting for an answer of their own.
create function game.other_hiders(p_match_id uuid, p_seat_id uuid) returns setof uuid
language sql stable set search_path = ''
begin atomic
  select a.seat_id from game.assignments a
    where a.match_id = p_match_id and a.role = 'hider' and a.seat_id <> p_seat_id
      and not game.is_out(a.match_id, a.seat_id)
      and not exists (select from game.snitches s
        where s.match_id = a.match_id and s.seat_id = a.seat_id and s.answered_at is null);
end;

-- Offers without an answer become catches at the time they ran out. True if any did.
create function game.expire_offers(p_match_id uuid, p_now timestamptz) returns boolean
language plpgsql set search_path = '' as $$
declare
  offer game.snitches;
  any_caught boolean := false;
begin
  for offer in select * from game.snitches s where s.match_id = p_match_id and s.answered_at is null
    and s.offer_until <= p_now and not game.is_out(s.match_id, s.seat_id) order by s.offer_until, s.seat_id
  loop
    perform game.record_outcome(p_match_id, offer.seat_id, 'caught', offer.tagger_seat_id, offer.offer_until);
    any_caught := true;
  end loop;
  return any_caught;
end $$;

-- Tell one tagger roughly where a hider is right now, if both phones know.
create function game.leave_clue(p_match_id uuid, p_to uuid, p_about uuid, p_kind text, p_sound text,
  p_now timestamptz, p_shown interval) returns void
language plpgsql set search_path = '' as $$
declare
  way text;
  metres integer;
begin
  select (array['north','northeast','east','southeast','south','southwest','west','northwest'])[
      1 + floor(coalesce(gis.st_azimuth(t.position, h.position), 0) / (pi() / 4) + 0.5)::integer % 8],
      greatest(20, round(gis.st_distance(t.position, h.position) / 20)::integer * 20)
    into way, metres
    from game.latest_fixes t
    join game.latest_fixes h on h.match_id = t.match_id and h.seat_id = p_about
    join game.matches m on m.id = t.match_id
    join game.lobbies l on l.id = m.lobby_id
    where t.match_id = p_match_id and t.seat_id = p_to
      and least(t.captured_at, h.captured_at) >= p_now - interval '10 seconds'
      and greatest(t.accuracy_m, h.accuracy_m) <= game.fix_limit(l.settings);
  insert into game.clues(match_id, to_seat_id, about_seat_id, kind, sound, direction, about_m, shown_until)
    values (p_match_id, p_to, p_about, p_kind, p_sound, way, metres, p_now + p_shown)
    on conflict (match_id, to_seat_id, about_seat_id, kind) do update set sound = excluded.sound,
      direction = excluded.direction, about_m = excluded.about_m, shown_until = excluded.shown_until;
end $$;

-- When this many seconds of play will have passed. Breaks do not count. Null if
-- the game ends first.
create function game.play_time_after(p_match_id uuid, p_now timestamptz, p_seconds integer) returns timestamptz
language plpgsql stable set search_path = '' as $$
declare
  remaining interval := make_interval(secs => p_seconds);
  part record;
begin
  for part in select greatest(r.starts_at, p_now) as opens, r.ends_at from game.rounds r
    where r.match_id = p_match_id and r.ends_at > p_now order by r.round_index
  loop
    if part.ends_at - part.opens >= remaining then return part.opens + remaining; end if;
    remaining := remaining - (part.ends_at - part.opens);
  end loop;
  return null;
end $$;

-- True while nobody can catch this hider, for whatever reason.
create or replace function game.box_safe(p_match_id uuid, p_seat_id uuid, p_now timestamptz) returns boolean
language sql stable set search_path = ''
return exists (select from game.boxes b
    where b.match_id = p_match_id and b.seat_id = p_seat_id and b.safe_until > p_now)
  or exists (select from game.taunts t
    where t.match_id = p_match_id and t.seat_id = p_seat_id and t.safe_until > p_now)
  or exists (select from game.snitches s where s.match_id = p_match_id and s.seat_id = p_seat_id
    and case when s.answered_at is null then s.offer_until > p_now
      else s.answered_at + interval '20 seconds' > p_now end);

-- True if something holds the catch off: a shield from a box, then one from a
-- taunt, then the offer to snitch. The evidence goes, and none is collected
-- while the hider is safe, so a new catch starts from nothing after it.
create or replace function game.use_shield(p_match_id uuid, p_hider uuid, p_tagger uuid, p_now timestamptz) returns boolean
language plpgsql set search_path = '' as $$
begin
  update game.boxes set used_at = p_now, used_on = p_tagger, safe_until = p_now + interval '30 seconds'
    where match_id = p_match_id and seat_id = p_hider and power = 'shield' and used_at is null;
  if not found then
    -- However many taunts have paid off, they are one shield.
    update game.taunts set used_on = p_tagger, safe_until = p_now + interval '30 seconds'
      where match_id = p_match_id and seat_id = p_hider and used_on is null and shield_at <= p_now;
  end if;
  if not found then
    insert into game.snitches(match_id, seat_id, tagger_seat_id, offer_until)
      select m.id, p_hider, p_tagger, least(p_now + interval '13 seconds', m.deadline)
      from game.matches m join game.lobbies l on l.id = m.lobby_id
      where m.id = p_match_id and l.settings ? 'snitch'
        and (select count(*) from game.other_hiders(p_match_id, p_hider)) >= 2
      on conflict do nothing;
  end if;
  if not found then return false; end if;
  delete from game.pair_evidence where match_id = p_match_id and hider_seat_id = p_hider;
  return true;
end $$;

-- A reading that is good enough to act on.
create function game.has_reading(p_match_id uuid, p_seat_id uuid, p_now timestamptz) returns boolean
language sql stable set search_path = ''
return exists (select from game.latest_fixes f join game.matches m on m.id = f.match_id join game.lobbies l on l.id = m.lobby_id
  where f.match_id = p_match_id and f.seat_id = p_seat_id and f.captured_at >= p_now - interval '10 seconds'
    and f.accuracy_m <= game.fix_limit(l.settings));

create function game.can_taunt(p_match_id uuid, p_seat_id uuid, p_now timestamptz) returns boolean
language sql stable set search_path = ''
return exists (select from game.matches m join game.lobbies l on l.id = m.lobby_id
    join game.assignments a on a.match_id = m.id and a.seat_id = p_seat_id
  where m.id = p_match_id and l.settings ? 'taunt' and m.phase = 'active' and m.revealed_at is not null
    and m.deadline >= p_now + interval '10 seconds' and a.role = 'hider' and not game.is_out(m.id, p_seat_id)
    and not exists (select from game.taunts t
      where t.match_id = m.id and t.seat_id = p_seat_id and t.round_index = m.round_index)
    and not exists (select from game.snitches s
      where s.match_id = m.id and s.seat_id = p_seat_id and s.answered_at is null));

-- The caller's own side of both rules. Empty before the reveal, after the game
-- and without the settings. Holds the lobby lock like every reply.
create function game.move_view(p_lobby_id uuid, p_seat_id uuid, p_now timestamptz) returns jsonb
language plpgsql stable set search_path = '' as $$
declare
  config jsonb;
  m game.matches;
  own_role text;
  view jsonb := '{}';
  offer game.snitches;
  shield text := 'none';
  shield_at timestamptz;
begin
  select settings into config from game.lobbies where id = p_lobby_id and status = 'playing';
  if config is null or not config ?| array['snitch','taunt'] then return '{}'; end if;
  select * into strict m from game.matches where lobby_id = p_lobby_id;
  if m.revealed_at is null then return '{}'; end if;
  -- Spectators hear nothing.
  if game.is_out(m.id, p_seat_id) then return jsonb_build_object('moves', '{}'::jsonb); end if;
  select role into strict own_role from game.assignments where match_id = m.id and seat_id = p_seat_id;

  if own_role = 'tagger' then
    -- Empty lists disappear with the nulls.
    select jsonb_build_object(
      'caught', (select jsonb_agg(jsonb_build_object('seatId', s.seat_id, 'until', game.wire_time(s.offer_until)) order by s.seat_id)
        from game.snitches s where s.match_id = m.id and s.tagger_seat_id = p_seat_id and s.answered_at is null
          and s.offer_until > p_now and not game.is_out(m.id, s.seat_id)),
      'blocked', (select jsonb_agg(jsonb_build_object('seatId', b.seat_id, 'until', game.wire_time(b.safe_until), 'by', b.reason) order by b.seat_id)
        from (select s.seat_id, s.answered_at + interval '20 seconds' as safe_until, 'snitch' as reason from game.snitches s
            where s.match_id = m.id and s.tagger_seat_id = p_seat_id
          union all select t.seat_id, t.safe_until, 'shield' from game.taunts t where t.match_id = m.id and t.used_on = p_seat_id) b
        where b.safe_until > p_now and not game.is_out(m.id, b.seat_id)),
      'clues', (select jsonb_agg(jsonb_build_object('kind', c.kind, 'seatId', c.about_seat_id, 'sound', c.sound,
          'direction', c.direction, 'aboutM', c.about_m, 'until', game.wire_time(c.shown_until)) order by c.kind, c.about_seat_id)
        from game.clues c where c.match_id = m.id and c.to_seat_id = p_seat_id and c.shown_until > p_now
          and not game.is_out(m.id, c.about_seat_id))) into view;
    view := coalesce((select jsonb_object_agg(e.key, e.value) from jsonb_each(view) e where e.value <> 'null'), '{}');
    return jsonb_build_object('moves', view);
  end if;

  select * into offer from game.snitches s where s.match_id = m.id and s.seat_id = p_seat_id;
  if found and offer.answered_at is null then
    view := jsonb_build_object('offer', jsonb_build_object('seatId', offer.tagger_seat_id, 'until', game.wire_time(offer.offer_until)));
  end if;
  view := view || coalesce((
    select jsonb_build_object('safe', jsonb_build_object('seatId', x.tagger, 'until', game.wire_time(x.safe_until)))
    from (select offer.tagger_seat_id as tagger, offer.answered_at + interval '20 seconds' as safe_until
        union all select t.used_on, t.safe_until from game.taunts t where t.match_id = m.id and t.seat_id = p_seat_id) x
    where x.safe_until > p_now order by x.safe_until desc limit 1), '{}');
  -- It says that somebody did it, never who.
  view := view || coalesce((
    select jsonb_build_object('snitchedOn', jsonb_build_object('until', game.wire_time(max(s.answered_at) + interval '30 seconds')))
    from game.snitches s where s.match_id = m.id and s.target_seat_id = p_seat_id
      and s.answered_at + interval '30 seconds' > p_now having count(*) > 0), '{}');
  if config ? 'taunt' then
    select case when min(t.shield_at) <= p_now then 'held' else 'earning' end, min(t.shield_at) into shield, shield_at
      from game.taunts t where t.match_id = m.id and t.seat_id = p_seat_id and t.used_on is null and t.shield_at is not null
      having count(*) > 0;
    view := view || jsonb_build_object('taunt', jsonb_build_object(
      'ready', game.can_taunt(m.id, p_seat_id, p_now),
      'shield', coalesce(shield, 'none'),
      'shieldAt', case when shield = 'earning' then game.wire_time(shield_at) end));
  end if;
  return jsonb_build_object('moves', view);
end $$;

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
      then jsonb_build_object('boxes', game.box_view(p_lobby_id, p_seat_id, p_now)) else '{}' end
    || game.move_view(p_lobby_id, p_seat_id, p_now);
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
  then jsonb_build_object('mysteryBoxes', p_settings -> 'mysteryBoxes') else '{}' end
|| case when p_settings ? 'snitch' then jsonb_build_object('snitch', true) else '{}' end
|| case when p_settings ? 'taunt' then jsonb_build_object('taunt', true) else '{}' end;

-- The settings check of the other rules moves to its own function unchanged, so
-- that this file does not repeat it. Existing callers keep the old name.
do $$ begin
  execute replace(pg_get_functiondef('game.normalize_settings(jsonb)'::regprocedure),
    'FUNCTION game.normalize_settings(', 'FUNCTION game.normalize_board(');
end $$;
create or replace function game.normalize_settings(p_settings jsonb) returns jsonb
language plpgsql stable set search_path = '' as $$
declare
  extras jsonb := '{}';
  settings jsonb;
  name text;
begin
  if p_settings is null or jsonb_typeof(p_settings) <> 'object' then return null; end if;
  foreach name in array array['snitch','taunt'] loop
    if p_settings ? name then
      -- Absent means off, so there is only one way to write each.
      if p_settings -> name <> 'true' then return null; end if;
      extras := extras || jsonb_build_object(name, true);
    end if;
  end loop;
  settings := game.normalize_board(p_settings - array['snitch','taunt']);
  -- Both start at the reveal, and a game of one round ends there.
  if extras <> '{}' and jsonb_array_length(settings -> 'roundSeconds') < 2 then return null; end if;
  return settings || extras;
end $$;

-- As before, and clues go with the positions they came from.
create or replace function game.clock_purge(p_match_id uuid) returns void
language sql set search_path = ''
begin atomic
  delete from game.latest_fixes where match_id = p_match_id;
  delete from game.pair_evidence where match_id = p_match_id;
  delete from game.exit_evidence where match_id = p_match_id;
  delete from game.clues where match_id = p_match_id;
  update game.coverage set last_qualified_at = null, round_samples = 0 where match_id = p_match_id;
end;

-- As before, but offers that ran out come first.
create or replace function game.advance(p_lobby_id uuid, p_now timestamptz) returns boolean
language plpgsql set search_path = '' as $$
declare
  m game.matches;
  next_at timestamptz;
  caught boolean;
begin
  select * into m from game.matches where lobby_id = p_lobby_id;
  if not found or m.deadline is null or p_now is null then return false; end if;
  -- Offers end with their round at the latest, so none is left for the loop.
  caught := game.expire_offers(m.id, p_now);
  if p_now < m.deadline then
    if caught and not game.settle(p_lobby_id, p_now) then
      update game.lobbies set revision = revision + 1 where id = p_lobby_id;
    end if;
    return caught;
  end if;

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

-- Everything after the lock. Tests call it with a chosen time.
create function game.play_move(p_command jsonb, p_seat_id uuid, p_now timestamptz) returns jsonb
language plpgsql set search_path = '' as $$
declare
  lobby constant uuid := (p_command ->> 'lobbyId')::uuid;
  move constant text := p_command ->> 'move';
  m game.matches;
  offer game.snitches;
  target uuid;
  claimed text;
begin
  -- Outside the block below: due transitions survive a rejected command.
  perform game.advance(lobby, p_now);
  begin
    select c.decision into strict claimed from game.claim_request('play_move_v1',
      (p_command ->> 'requestId')::uuid, p_command - 'requestId') c;
    if claimed = 'REQUEST_CONFLICT' then return game.failure(claimed); end if;
    if claimed = 'new' then
      update game.request_keys set lobby_id = lobby where guest_id = game.actor()
        and operation = 'play_move_v1' and request_id = (p_command ->> 'requestId')::uuid;
      select * into m from game.matches where lobby_id = lobby;
      -- The same answer for every role and state, so that round one stays secret.
      if m.phase is distinct from 'active' or m.revealed_at is null then
        raise exception using errcode = 'HR000', message = 'PHASE_CHANGED';
      end if;
      if move = 'taunt' then
        if not game.can_taunt(m.id, p_seat_id, p_now) then
          raise exception using errcode = 'HR000', message = 'PHASE_CHANGED';
        elsif not game.has_reading(m.id, p_seat_id, p_now) then
          -- A taunt has to cost something.
          raise exception using errcode = 'HR000', message = 'NOT_READY';
        end if;
        insert into game.taunts(match_id, round_index, seat_id, shield_at)
          values (m.id, m.round_index, p_seat_id, game.play_time_after(m.id, p_now, 60));
        perform game.leave_clue(m.id, a.seat_id, p_seat_id, 'taunt', p_command ->> 'sound', p_now, interval '8 seconds')
          from game.assignments a where a.match_id = m.id and a.role = 'tagger';
      else
        select * into offer from game.snitches s where s.match_id = m.id and s.seat_id = p_seat_id
          and s.answered_at is null and not game.is_out(s.match_id, s.seat_id);
        if not found then raise exception using errcode = 'HR000', message = 'PHASE_CHANGED'; end if;
        if move = 'accept' then
          perform game.record_outcome(m.id, p_seat_id, 'caught', offer.tagger_seat_id, p_now);
          if not game.settle(lobby, p_now) then
            update game.lobbies set revision = revision + 1 where id = lobby;
          end if;
        else
          select o.seat_id into target from game.other_hiders(m.id, p_seat_id) o(seat_id)
            order by game.has_reading(m.id, o.seat_id, p_now) desc, gen_random_uuid() limit 1;
          if not found then raise exception using errcode = 'HR000', message = 'NOT_READY'; end if;
          update game.snitches set answered_at = p_now, target_seat_id = target
            where match_id = m.id and seat_id = p_seat_id;
          perform game.leave_clue(m.id, offer.tagger_seat_id, target, 'snitch', null, p_now, interval '30 seconds');
        end if;
      end if;
    end if;
  exception when sqlstate 'HR000' then
    return game.failure(sqlerrm);
  end;
  return game.reply(lobby, p_seat_id, p_now, game.tracking(lobby, p_seat_id, p_now));
end $$;

create function game.play_move_v1(input jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  lobby uuid;
  delay integer;
  caller record;
begin
  if game.actor() is null then return game.failure('FORBIDDEN'); end if;
  if input is null or jsonb_typeof(input) <> 'object' or pg_column_size(input) > 4096
    or not game.has_keys(input, '{requestId,lobbyId,move}', case when input ->> 'move' = 'taunt' then '{sound}'::text[] else '{}' end)
    or game.live_uuid(input -> 'requestId') is null or game.live_uuid(input -> 'lobbyId') is null
    or jsonb_typeof(input -> 'move') <> 'string' or input ->> 'move' not in ('snitch','accept','taunt')
    or (input ->> 'move' = 'taunt' and (jsonb_typeof(input -> 'sound') is distinct from 'string'
      or input ->> 'sound' not in ('laugh','chicken','slow')))
    then return game.failure('INVALID_INPUT'); end if;
  delay := game.throttle('play_move_v1');
  if delay > 0 then return game.failure('RATE_LIMITED', delay); end if;
  lobby := (input ->> 'lobbyId')::uuid;
  select * into caller from game.lock_member(lobby);
  if not found then return game.failure('NOT_MEMBER'); end if;
  return game.play_move(input || jsonb_build_object('lobbyId', lobby), caller.seat_id, caller.locked_at);
exception when query_canceled or others then
  if sqlstate = '42501' and sqlerrm = 'FORBIDDEN' then return game.failure('FORBIDDEN'); end if;
  -- The browser retries a 5xx. Neither it nor the log sees row contents.
  raise log 'play_move_v1 failed with SQLSTATE %', sqlstate;
  raise exception using errcode = 'PT503', message = 'UNAVAILABLE';
end $$;
create function api.play_move_v1(input jsonb) returns jsonb language sql security invoker
  set search_path = '' return game.play_move_v1(input);

set role postgres;
-- The next two repeat their first version with one more operation.
create or replace function game.throttle(p_operation text) returns integer
language plpgsql set search_path = '' as $$
declare
  actor uuid := game.require_guest();
  ts timestamptz := clock_timestamp();
  quota integer;
  span interval := interval '1 minute';
  bucket game.rate_buckets;
begin
  case p_operation
    when 'create_lobby_v1' then quota := 5; span := interval '1 hour';
    when 'join_lobby_v1' then quota := 10;
    when 'manage_lobby_v1', 'preview_zones_v1', 'set_ready_v1', 'start_match_v1', 'play_move_v1' then quota := 20;
    when 'sync_v1', 'resume_v1' then quota := 60;
    when 'stop_tracking_v1' then return 0;
    else raise invalid_parameter_value using message = 'INVALID_INPUT';
  end case;
  insert into game.rate_buckets as b (guest_id,operation,resets_at,hits)
  values (actor,p_operation,ts + span,1)
  on conflict (guest_id,operation) do update set
    hits = case when b.resets_at <= ts then 1 else least(b.hits + 1,quota + 1) end,
    resets_at = case when b.resets_at <= ts then ts + span else b.resets_at end
  returning * into bucket;
  if bucket.hits <= quota then return 0; end if;
  return greatest(1,ceil(extract(epoch from bucket.resets_at - ts) * 1000)::integer);
end $$;

create or replace function game.claim_request(p_operation text, p_request_id uuid, p_payload jsonb)
returns table (decision text, receipt_id uuid)
language plpgsql set search_path = '' as $$
declare
  actor uuid := game.require_guest();
  ts timestamptz := clock_timestamp();
  digest bytea;
  original game.request_keys;
begin
  if p_payload is null or p_request_id is null or p_operation is null or p_operation not in (
    'create_lobby_v1','join_lobby_v1','manage_lobby_v1','set_ready_v1','start_match_v1','stop_tracking_v1',
    'play_move_v1'
  ) then raise invalid_parameter_value using message = 'INVALID_INPUT'; end if;
  digest := game.command_digest(p_payload);
  insert into game.request_keys as k (guest_id,operation,request_id,command_digest,expires_at)
  values (actor,p_operation,p_request_id,digest,ts + interval '24 hours')
  on conflict (guest_id,operation,request_id) do update
    set command_digest = excluded.command_digest, receipt_id = excluded.receipt_id,
        expires_at = excluded.expires_at, lobby_id = null
    where k.expires_at <= ts
  returning * into original;
  if found then
    return query select 'new'::text, original.receipt_id;
    return;
  end if;
  select * into strict original from game.request_keys k
  where k.guest_id = actor and k.operation = p_operation and k.request_id = p_request_id;
  if original.command_digest = digest then
    return query select 'replay'::text, original.receipt_id;
  else
    return query select 'REQUEST_CONFLICT'::text, null::uuid;
  end if;
end $$;

revoke create on schema game, api from homierun_engine;
revoke all on function game.play_move_v1(jsonb), api.play_move_v1(jsonb) from public, anon, authenticated;
grant execute on function game.play_move_v1(jsonb), api.play_move_v1(jsonb) to authenticated;
