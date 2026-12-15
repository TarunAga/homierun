-- W01. Expose only explicitly granted api RPCs. The game role runs private
-- functions for future wrappers. It cannot sign in, bypass RLS or own tables.
create schema api;
create schema game;
create schema gis;
create extension if not exists postgis with schema gis;
create extension if not exists pgcrypto with schema extensions;

do $$
begin
  if not exists (select from pg_roles where rolname = 'homierun_engine') then
    create role homierun_engine nologin noinherit nobypassrls;
  end if;
  if exists (select from pg_roles where rolname = 'homierun_engine'
             and (rolcanlogin or rolbypassrls or rolsuper or rolcreaterole)) then
    raise exception 'Unexpected permissions for the game engine';
  end if;
end $$;
grant homierun_engine to postgres;
revoke all on schema api, game, gis from public, anon, authenticated;
grant usage on schema api to authenticated;
grant usage on schema game, gis, extensions to homierun_engine;
-- A per-schema default cannot undo the implicit global PUBLIC execute grant.
alter default privileges for role homierun_engine revoke execute on functions from public;
alter default privileges in schema game, api revoke all on functions from anon, authenticated;
alter default privileges in schema game, api revoke all on tables from public, anon, authenticated;

-- This FK is also a live account check. The activity upsert in require_guest
-- cannot recreate an identity using a still-valid token after account deletion.
create table game.guest_activity (
  guest_id uuid primary key references auth.users(id) on delete cascade,
  last_seen_at timestamptz not null default clock_timestamp()
);
create index guest_activity_expiry on game.guest_activity(last_seen_at);

create table game.lobbies (
  id uuid primary key default gen_random_uuid(),
  leader_seat_id uuid not null,
  status text not null default 'waiting' check (status in ('waiting','playing','finished','cancelled')),
  settings jsonb check (jsonb_typeof(settings) = 'object'),
  settings_version integer not null default 1 check (settings_version > 0),
  revision bigint not null default 0 check (revision >= 0),
  invite_digest bytea unique,
  code_digest bytea unique,
  created_at timestamptz not null default clock_timestamp(),
  last_active_at timestamptz not null default clock_timestamp(),
  expires_at timestamptz not null default clock_timestamp() + interval '30 minutes',
  check ((invite_digest is null) = (code_digest is null)),
  check (status = 'waiting' or invite_digest is null),
  check ((status in ('finished','cancelled')) = (settings is null))
);
create index lobby_expiry on game.lobbies(expires_at) where status <> 'playing';

create table game.members (
  lobby_id uuid not null references game.lobbies on delete cascade,
  seat_id uuid not null default gen_random_uuid(),
  guest_id uuid not null references game.guest_activity,
  nickname text not null check (nickname = btrim(nickname) and nickname <> ''
                                and nickname !~ '[[:cntrl:]]' and nickname is nfc normalized),
  ready_version integer check (ready_version > 0),
  ready_fix_at timestamptz,
  heartbeat_at timestamptz not null default clock_timestamp(),
  participating boolean not null default true,
  withdrawn_at timestamptz,
  capture_watermark timestamptz,
  primary key (lobby_id,seat_id),
  unique (lobby_id,guest_id),
  check ((ready_version is null) = (ready_fix_at is null))
);
create unique index one_current_lobby on game.members(guest_id) where participating;
create index retained_memberships on game.members(guest_id);
create unique index unique_nickname on game.members(lobby_id,lower(nickname));
-- Generate the leader seat UUID before inserting the lobby, then insert the
-- matching member in the same transaction. A leader cannot cross lobbies.
alter table game.lobbies add constraint leader_in_roster
  foreign key (id,leader_seat_id) references game.members(lobby_id,seat_id)
  deferrable initially deferred;

create table game.matches (
  id uuid primary key default gen_random_uuid(),
  lobby_id uuid not null unique references game.lobbies on delete cascade,
  ruleset_version text not null,
  center gis.geography(Point,4326),
  park_outline gis.geometry(Polygon,4326),
  anchor_at timestamptz not null,
  phase text not null check (phase in ('dispersal','active','intermission','finished','cancelled')),
  round_index integer check (round_index between 1 and 10),
  deadline timestamptz,
  revealed_at timestamptz,
  terminal_reason text,
  winner text check (winner in ('taggers','hiders','incomplete')),
  unique (id,lobby_id),
  check ((phase in ('finished','cancelled')) = (deadline is null)),
  check ((phase in ('finished','cancelled')) = (center is null)),
  check (center is not null or park_outline is null),
  check ((phase = 'finished') = (winner is not null)),
  check (winner <> 'incomplete' or terminal_reason is not null),
  check (phase <> 'active' or round_index is not null)
);
create index due_matches on game.matches(deadline) where deadline is not null;

create table game.rounds (
  match_id uuid not null references game.matches on delete cascade,
  round_index integer not null check (round_index between 1 and 10),
  starts_at timestamptz not null,
  ends_at timestamptz not null,
  radius_m numeric(7,3) not null check (radius_m between 50 and 3000),
  clipped_zone gis.geometry(Polygon,4326),
  break_seconds integer not null check (break_seconds = 0 or break_seconds between 15 and 1800),
  primary key (match_id,round_index),
  check (ends_at - starts_at between interval '30 seconds' and interval '900 seconds')
);
alter table game.matches add constraint current_round
  foreign key (id,round_index) references game.rounds deferrable initially deferred;

-- W06 inserts the whole frozen schedule in its start transaction. Recheck
-- neighbours at commit so row order cannot change validity.
create function game.check_schedule() returns trigger
language plpgsql set search_path = '' as $$
begin
  if not exists (select from game.matches where id = new.match_id) then return null; end if;
  if exists (
    select from (
      select round_index, starts_at, radius_m, break_seconds,
        lag(ends_at + make_interval(secs => break_seconds)) over w as expected_start,
        lag(radius_m) over w as previous_radius,
        row_number() over w as ordinal, count(*) over () as total
      from game.rounds where match_id = new.match_id window w as (order by round_index)
    ) r where round_index <> ordinal or starts_at <> expected_start
      or radius_m >= previous_radius or (break_seconds = 0) <> (ordinal = total)
  ) then raise check_violation using message = 'Invalid round sequence'; end if;
  return null;
end $$;
create constraint trigger valid_schedule after insert on game.rounds
  deferrable initially deferred for each row execute function game.check_schedule();

create table game.assignments (
  match_id uuid not null,
  lobby_id uuid not null,
  seat_id uuid not null,
  role text not null check (role in ('tagger','hider')),
  primary key (match_id,seat_id),
  foreign key (match_id,lobby_id) references game.matches(id,lobby_id) on delete cascade,
  foreign key (lobby_id,seat_id) references game.members deferrable initially deferred
);
create index roster_assignments on game.assignments(lobby_id,seat_id);

create table game.outcomes (
  match_id uuid not null,
  seat_id uuid not null,
  round_index integer not null,
  reason text not null check (reason in ('caught','disqualified','survived','unverified')),
  decided_at timestamptz not null,
  tagger_seat_id uuid,
  primary key (match_id,seat_id),
  foreign key (match_id,seat_id) references game.assignments on delete cascade,
  foreign key (match_id,round_index) references game.rounds on delete cascade,
  foreign key (match_id,tagger_seat_id) references game.assignments,
  check ((reason = 'caught') = (tagger_seat_id is not null)),
  check (seat_id <> tagger_seat_id)
);

create table game.latest_fixes (
  match_id uuid not null,
  round_index integer not null,
  seat_id uuid not null,
  fix_id uuid not null,
  position gis.geography(Point,4326) not null,
  accuracy_m double precision not null check (accuracy_m > 0 and accuracy_m < 'Infinity'::float8),
  captured_at timestamptz not null,
  received_at timestamptz not null,
  primary key (match_id,seat_id),
  foreign key (match_id,seat_id) references game.assignments on delete cascade,
  foreign key (match_id,round_index) references game.rounds on delete cascade
);
create index fixes_expiry on game.latest_fixes(captured_at);

-- Survives evidence purges until retry expiry. The member's capture watermark
-- rejects older samples even after a fix ID has aged out.
create table game.seen_fixes (
  lobby_id uuid not null,
  seat_id uuid not null,
  fix_id uuid not null,
  expires_at timestamptz not null,
  primary key (lobby_id,seat_id,fix_id),
  foreign key (lobby_id,seat_id) references game.members on delete cascade
);
create index seen_fixes_expiry on game.seen_fixes(expires_at);

create table game.pair_evidence (
  match_id uuid not null,
  round_index integer not null,
  tagger_seat_id uuid not null,
  hider_seat_id uuid not null,
  tagger_fix_id uuid not null,
  hider_fix_id uuid not null,
  tagger_captured_at timestamptz not null,
  hider_captured_at timestamptz not null,
  expires_at timestamptz not null,
  primary key (match_id,tagger_seat_id,hider_seat_id),
  foreign key (match_id,tagger_seat_id) references game.assignments on delete cascade,
  foreign key (match_id,hider_seat_id) references game.assignments on delete cascade,
  foreign key (match_id,round_index) references game.rounds on delete cascade,
  check (tagger_seat_id <> hider_seat_id)
);
create index pair_expiry on game.pair_evidence(expires_at);

create table game.exit_evidence (
  match_id uuid not null,
  round_index integer not null,
  seat_id uuid not null,
  fix_id uuid not null,
  captured_at timestamptz not null,
  expires_at timestamptz not null,
  primary key (match_id,seat_id),
  foreign key (match_id,seat_id) references game.assignments on delete cascade,
  foreign key (match_id,round_index) references game.rounds on delete cascade
);
create index exit_expiry on game.exit_evidence(expires_at);

-- NULL seat is the union of all tagger observations. Exactly one aggregate
-- row per match is possible, even with a NULL key.
create table game.coverage (
  match_id uuid not null references game.matches on delete cascade,
  seat_id uuid,
  last_qualified_at timestamptz,
  round_samples integer not null default 0 check (round_samples >= 0),
  insufficient boolean not null default false,
  unique nulls not distinct (match_id,seat_id),
  foreign key (match_id,seat_id) references game.assignments on delete cascade
);

create table game.request_keys (
  guest_id uuid not null references game.guest_activity on delete cascade,
  operation text not null,
  request_id uuid not null,
  command_digest bytea not null,
  receipt_id uuid not null default gen_random_uuid(),
  lobby_id uuid references game.lobbies on delete set null,
  expires_at timestamptz not null,
  primary key (guest_id,operation,request_id)
);
create index request_expiry on game.request_keys(expires_at);
create index request_lobby on game.request_keys(lobby_id) where lobby_id is not null;

create table game.rate_buckets (
  guest_id uuid not null references game.guest_activity on delete cascade,
  operation text not null,
  resets_at timestamptz not null,
  hits integer not null check (hits > 0),
  primary key (guest_id,operation)
);
create index rate_expiry on game.rate_buckets(resets_at);

-- No API role has game schema usage, table privileges or an RLS policy.
-- All engine writes, including private RPC implementations, pass through RLS.
revoke all on all tables in schema game from public, anon, authenticated;
do $$
declare t record;
begin
  for t in select tablename from pg_tables where schemaname = 'game' loop
    execute format('alter table game.%I enable row level security', t.tablename);
    execute format('alter table game.%I force row level security', t.tablename);
    execute format('create policy engine_access on game.%I to homierun_engine using (true) with check (true)', t.tablename);
  end loop;
end $$;
grant select, insert, update, delete on all tables in schema game to homierun_engine;
-- Frozen records are removed by parent cascade only. W10 may erase clipped
-- geometry without gaining the ability to rewrite the schedule.
revoke update, delete on game.assignments, game.rounds, game.outcomes from homierun_engine;
grant update (clipped_zone) on game.rounds to homierun_engine;

-- Invoker-only helpers. W05/W06/W09 grant authenticated execution only on
-- specific api wrappers and their private, purpose-bound entry points.
-- Use a SQL-standard body to resolve Supabase's auth functions when the
-- migration is parsed. The engine only needs EXECUTE on those functions.
create function game.actor() returns uuid
language sql stable set search_path = ''
return case when auth.jwt() ->> 'is_anonymous' = 'true' then auth.uid() end;

create function game.require_guest() returns uuid
language plpgsql set search_path = '' as $$
declare actor uuid := game.actor();
begin
  if actor is null then
    raise insufficient_privilege using message = 'FORBIDDEN';
  end if;
  insert into game.guest_activity(guest_id) values (actor)
    on conflict (guest_id) do update set last_seen_at = clock_timestamp();
  return actor;
exception when foreign_key_violation then
  raise insufficient_privilege using message = 'FORBIDDEN';
end $$;

-- Serialize creates and joins before taking a lobby lock. Keep a distinct
-- namespace for these transaction-scoped locks. A collision just queues work.
create function game.lock_guest() returns uuid
language plpgsql set search_path = '' as $$
declare actor uuid := game.require_guest();
begin
  perform pg_advisory_xact_lock(1729, hashtext(actor::text));
  return actor;
end $$;

-- Existing lobby commands. Check membership cheaply before waiting on a
-- lobby row. Re-read under a fresh READ COMMITTED snapshot after the lock.
-- Terminal rosters remain readable via resume until expiry.
create function game.lock_member(p_lobby_id uuid)
returns table (seat_id uuid, is_leader boolean, locked_at timestamptz)
language plpgsql set search_path = '' as $$
declare actor uuid := game.require_guest();
begin
  if not exists (select from game.members m where m.lobby_id = p_lobby_id and m.guest_id = actor)
    then return; end if;
  perform 1 from game.lobbies l where l.id = p_lobby_id for update;
  if not found then return; end if;
  locked_at := clock_timestamp();
  return query select m.seat_id, m.seat_id = l.leader_seat_id, locked_at
    from game.members m join game.lobbies l on m.lobby_id = l.id
    where l.id = p_lobby_id and m.guest_id = actor
      and (m.participating or (l.status in ('finished','cancelled') and l.expires_at > locked_at));
end $$;

-- One atomic fixed-window bucket per guest and operation. Call before taking
-- a lobby lock. Zero allows the request, otherwise return retryAfterMs.
create function game.throttle(p_operation text) returns integer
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
    when 'manage_lobby_v1', 'preview_zones_v1', 'set_ready_v1', 'start_match_v1' then quota := 20;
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

-- The engine has no Vault privileges. Only this non-exposed function can
-- sign a command. It uses one fixed key and never returns the key itself.
do $$
begin
  perform vault.create_secret(encode(extensions.gen_random_bytes(32), 'hex'), 'homierun_command_v1');
end $$;
create function game.command_digest(p_payload jsonb) returns bytea
language sql security definer set search_path = '' as $$
  select extensions.hmac(p_payload::text, decrypted_secret, 'sha256')
  from vault.decrypted_secrets
  where name = 'homierun_command_v1' and auth.uid() is not null
$$;

-- Use in the same transaction as the mutation. Return the original receipt
-- for identical retries, never an old snapshot. Sync instead uses seen_fixes.
create function game.claim_request(p_operation text, p_request_id uuid, p_payload jsonb)
returns table (decision text, receipt_id uuid)
language plpgsql set search_path = '' as $$
declare
  actor uuid := game.require_guest();
  ts timestamptz := clock_timestamp();
  digest bytea;
  original game.request_keys;
begin
  if p_payload is null or p_request_id is null or p_operation is null or p_operation not in (
    'create_lobby_v1','join_lobby_v1','manage_lobby_v1','set_ready_v1','start_match_v1','stop_tracking_v1'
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

revoke all on all functions in schema game, api from public, anon, authenticated;
grant execute on all functions in schema game to homierun_engine;
