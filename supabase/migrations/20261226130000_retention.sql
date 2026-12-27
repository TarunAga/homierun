-- W10. Scheduled advancement, expiry, guest cleanup, health and admission.
--
-- pg_cron signs in as homierun_jobs, which can only execute the entry points
-- granted at the end of this file. Each visit to a lobby is one short
-- transaction that takes the lobby lock first, skips it when busy and samples
-- the time afterwards, exactly like a request from a player.
create extension if not exists pg_cron with schema pg_catalog;

do $$
begin
  if not exists (select from pg_roles where rolname = 'homierun_jobs') then
    -- pg_cron opens a local connection as this role, so it needs LOGIN. It has
    -- no password, so password sign-in from elsewhere is impossible.
    create role homierun_jobs login noinherit nobypassrls connection limit 10;
  end if;
  if exists (select from pg_roles where rolname = 'homierun_jobs'
             and (rolbypassrls or rolsuper or rolcreaterole or rolcreatedb or rolreplication)) then
    raise exception 'Unexpected permissions for the scheduled jobs';
  end if;
end $$;
grant homierun_jobs to postgres;
-- Applied at sign-in. A procedure that commits cannot pin its own settings.
alter role homierun_jobs set search_path = '';
alter role homierun_jobs set lock_timeout = '2s';
alter role homierun_jobs set statement_timeout = '55s';

-- One row, changed by an operator only. It starts closed, so applying this to a
-- hosted project never admits players. supabase/seed.sql opens local stacks.
create table game.admission (
  only_row boolean primary key default true check (only_row),
  is_open boolean not null default false,
  max_live integer not null default 1 check (max_live between 1 and 100)
);
insert into game.admission default values;

-- The last completed run of each job. Counts only, never a name or an ID.
create table game.job_runs (
  job text primary key,
  installed_at timestamptz not null default clock_timestamp(),
  last_success_at timestamptz,
  duration_ms integer,
  processed integer,
  failed integer
);
insert into game.job_runs(job) values ('sweep'), ('purge'), ('guests');

alter table game.admission enable row level security;
alter table game.admission force row level security;
alter table game.job_runs enable row level security;
alter table game.job_runs force row level security;
create policy engine_access on game.admission for select to homierun_engine using (true);
create policy engine_access on game.job_runs to homierun_engine using (true) with check (true);
revoke all on game.admission, game.job_runs from public, anon, authenticated;
grant select on game.admission to homierun_engine;
grant select, update on game.job_runs to homierun_engine;

grant create on schema game, api to homierun_engine;
set role homierun_engine;

-- ---------------------------------------------------------------------------
-- Admission
-- ---------------------------------------------------------------------------

-- A match stops counting at its final deadline, even before anyone notices.
create function game.live_matches() returns bigint
language sql volatile set search_path = ''
return (select count(*) from game.matches m where m.deadline is not null and exists (
  select from game.rounds r where r.match_id = m.id and r.ends_at > clock_timestamp()));

-- Raising HR000 makes start_match_v1 undo the whole attempt and return the
-- code. The lock lasts until commit, so two starts cannot share the last slot.
-- A retry of a start that succeeded inserts nothing and never gets here.
create function game.check_admission() returns trigger
language plpgsql set search_path = '' as $$
begin
  perform pg_advisory_xact_lock(1730, 0);
  if not exists (select from game.admission a where a.is_open and game.live_matches() < a.max_live) then
    raise exception using errcode = 'HR000', message = 'CAPACITY_REACHED';
  end if;
  return new;
end $$;

-- W06's handler returns the bare code. Add the delay here instead of copying
-- its body. Full and closed look the same. The app holds the leader's other
-- controls while it waits, so keep this short.
create or replace function api.start_match_v1(input jsonb) returns jsonb
language sql security invoker set search_path = ''
return (select case when r ->> 'code' = 'CAPACITY_REACHED'
    then r || jsonb_build_object('retryAfterMs', 10000) else r end
  from game.start_match_v1(input) r);

-- ---------------------------------------------------------------------------
-- Work on one lobby. Returns no row once nothing is left. A failure is undone
-- and counted, and the caller passes that lobby as visited.
-- ---------------------------------------------------------------------------
create function game.job_step(p_step text, p_visited uuid[]) returns table (lobby_id uuid, failed boolean)
language plpgsql security definer set search_path = '' as $$
declare
  ts timestamptz := clock_timestamp();
begin
  case p_step
    when 'advance' then
      select l.id into lobby_id from game.matches m join game.lobbies l on l.id = m.lobby_id
        where m.deadline <= ts and l.id <> all (p_visited)
        order by m.deadline limit 1 for update of l skip locked;
    when 'expire' then
      select l.id into lobby_id from game.lobbies l
        where l.status = 'waiting' and l.status <> 'playing' and l.expires_at <= ts and l.id <> all (p_visited)
        order by l.expires_at limit 1 for update skip locked;
    when 'positions' then
      -- Catch evidence exists only between opposing roles. Visit every match in
      -- a round, so that being held up by the purge says nothing about them.
      select l.id into lobby_id from game.lobbies l
        where l.id <> all (p_visited) and l.id in (select m.lobby_id from game.matches m where m.phase = 'active' or m.id in (
          select f.match_id from game.latest_fixes f where f.captured_at < ts - interval '10 seconds'
          union all select p.match_id from game.pair_evidence p where p.expires_at < ts
          union all select e.match_id from game.exit_evidence e where e.expires_at < ts))
        limit 1 for update skip locked;
    when 'delete' then
      select l.id into lobby_id from game.lobbies l
        where l.status in ('finished','cancelled') and l.status <> 'playing' and l.expires_at <= ts
          and l.id <> all (p_visited)
        order by l.expires_at limit 1 for update skip locked;
  end case;
  if lobby_id is null then return; end if;

  ts := clock_timestamp();
  failed := false;
  begin
    case p_step
      when 'advance', 'expire' then
        perform game.settle_due(lobby_id, ts);
      when 'positions' then
        -- Scoring and the tracking word already ignore these rows.
        delete from game.latest_fixes f using game.matches m where m.lobby_id = job_step.lobby_id
          and f.match_id = m.id and f.captured_at < ts - interval '10 seconds';
        delete from game.pair_evidence p using game.matches m where m.lobby_id = job_step.lobby_id
          and p.match_id = m.id and p.expires_at < ts;
        delete from game.exit_evidence e using game.matches m where m.lobby_id = job_step.lobby_id
          and e.match_id = m.id and e.expires_at < ts;
      when 'delete' then
        delete from game.lobbies l where l.id = job_step.lobby_id;
        -- Check the roster links now, while a failure still affects one lobby.
        set constraints all immediate;
        set constraints all deferred;
    end case;
  exception when others then
    failed := true;
    raise log 'Scheduled % failed for one lobby with SQLSTATE %', p_step, sqlstate;
  end;
  return next;
end $$;

-- Retry receipts, throttles and fix IDs expire on their own. Oldest first, at
-- most p_limit of each kind. Rows in use are left for the next batch. Without
-- fresh statistics the planner would sort the whole table for every batch, so
-- hold it to the expiry index.
create function game.purge_rows(p_limit integer) returns table (removed integer, more boolean)
language plpgsql security definer set search_path = '' set enable_sort = off as $$
declare
  ts constant timestamptz := clock_timestamp();
  batch integer;
begin
  delete from game.seen_fixes where ctid = any (array(select s.ctid from game.seen_fixes s
    where s.expires_at <= ts order by s.expires_at limit p_limit for update skip locked));
  get diagnostics batch = row_count;
  removed := batch;
  more := batch >= p_limit;
  delete from game.request_keys where ctid = any (array(select k.ctid from game.request_keys k
    where k.expires_at <= ts order by k.expires_at limit p_limit for update skip locked));
  get diagnostics batch = row_count;
  removed := removed + batch;
  more := more or batch >= p_limit;
  delete from game.rate_buckets where ctid = any (array(select b.ctid from game.rate_buckets b
    where b.resets_at <= ts order by b.resets_at limit p_limit for update skip locked));
  get diagnostics batch = row_count;
  removed := removed + batch;
  more := more or batch >= p_limit;
  return next;
end $$;

create function game.record_run(p_job text, p_started timestamptz, p_processed integer, p_failed integer)
returns void language plpgsql security definer set search_path = '' as $$
begin
  update game.job_runs set last_success_at = clock_timestamp(), processed = p_processed, failed = p_failed,
    duration_ms = extract(epoch from clock_timestamp() - p_started) * 1000 where job = p_job;
exception when others then
  -- Health reports the job as late if this keeps happening.
  raise log 'Recording % failed with SQLSTATE %', p_job, sqlstate;
end $$;

-- ---------------------------------------------------------------------------
-- Health. Totals, ages and sizes only.
-- ---------------------------------------------------------------------------
create function game.health() returns jsonb
language plpgsql set search_path = '' as $$
declare
  ts constant timestamptz := clock_timestamp();
  late constant timestamptz := ts - interval '2 minutes';
  jobs jsonb;
  overdue jsonb;
  positions bigint;
  keys_hour bigint;
  backlog bigint;
  alerts text[];
begin
  select jsonb_object_agg(job, jsonb_build_object('lastSuccess', game.wire_time(last_success_at),
      'ageSeconds', extract(epoch from ts - last_success_at)::integer,
      'durationMs', duration_ms, 'processed', processed, 'failed', failed)),
    -- Two missed runs, plus a little slack.
    coalesce(array_agg(upper(job) || '_LATE' order by job) filter (where coalesce(last_success_at, installed_at)
      < ts - case job when 'guests' then interval '130 minutes' else interval '150 seconds' end), '{}')
    || coalesce(array_agg(upper(job) || '_FAILURES' order by job) filter (where failed > 0), '{}')
    || coalesce(array_agg(upper(job) || '_SLOW' order by job) filter (where duration_ms > 15000), '{}')
  into jobs, alerts from game.job_runs;

  overdue := jsonb_build_object(
    'matches', (select count(*) from game.matches where deadline < late),
    'waitingLobbies', (select count(*) from game.lobbies where status = 'waiting' and status <> 'playing' and expires_at < late),
    'endedLobbies', (select count(*) from game.lobbies
      where status in ('finished','cancelled') and status <> 'playing' and expires_at < late));
  positions := (select count(*) from game.latest_fixes where captured_at < late - interval '10 seconds')
    + (select count(*) from game.pair_evidence where expires_at < late)
    + (select count(*) from game.exit_evidence where expires_at < late);
  -- Keys last 24 hours, so this counts the ones made in the past hour.
  select count(*) into keys_hour from game.request_keys where expires_at > ts + interval '23 hours';
  -- Expired rows the purge has not reached. Stop counting at 100,000 of each.
  backlog := (select count(*) from (select from game.request_keys where expires_at < late limit 100000) k)
    + (select count(*) from (select from game.seen_fixes where expires_at < late limit 100000) s)
    + (select count(*) from (select from game.rate_buckets where resets_at < late limit 100000) b);

  if overdue ->> 'matches' <> '0' then alerts := alerts || 'MATCHES_OVERDUE'::text; end if;
  if overdue ->> 'waitingLobbies' <> '0' then alerts := alerts || 'LOBBIES_OVERDUE'::text; end if;
  if overdue ->> 'endedLobbies' <> '0' then alerts := alerts || 'RESULTS_NOT_DELETED'::text; end if;
  if positions > 0 then alerts := alerts || 'POSITIONS_NOT_DELETED'::text; end if;
  if backlog > 0 then alerts := alerts || 'PURGE_BACKLOG'::text; end if;
  if keys_hour > 10000 then alerts := alerts || 'REQUEST_KEYS_GROWING'::text; end if;

  return jsonb_build_object('checkedAt', game.wire_time(ts), 'alerts', to_jsonb(alerts), 'jobs', jobs,
    'overdue', overdue, 'expiredPositions', positions, 'requestKeysLastHour', keys_hour, 'purgeBacklog', backlog,
    'admission', (select jsonb_build_object('open', is_open, 'maxLive', max_live, 'live', game.live_matches())
      from game.admission),
    -- Row counts are the server's own estimates.
    'tables', (select jsonb_object_agg(c.relname, jsonb_build_object('rows', pg_stat_get_live_tuples(c.oid),
        'bytes', pg_total_relation_size(c.oid)))
      from pg_class c where c.relnamespace = to_regnamespace('game') and c.relkind = 'r'));
end $$;

-- Runs as its own job, so a broken sweep still reaches the database log.
create function game.report_health() returns void
language plpgsql security definer set search_path = '' as $$
declare alerts jsonb := game.health() -> 'alerts';
begin
  if alerts <> '[]' then raise warning 'HomieRun health alerts: %', alerts; end if;
end $$;

set role postgres;
revoke create on schema game, api from homierun_engine;

-- The engine can start matches only through admission. An operator repairing
-- data as postgres is not limited.
create trigger check_admission before insert on game.matches for each row
  when (current_user = 'homierun_engine') execute function game.check_admission();

-- Takes the same lock as a start, so once this commits no start that saw the
-- old values can still succeed. Null keeps a value. Running matches continue.
-- Run it as one statement on its own. Inside an open transaction it would keep
-- the lock and hold up every start until that ends.
create function game.set_admission(p_open boolean default null, p_max_live integer default null)
returns table (is_open boolean, max_live integer)
language plpgsql set search_path = '' set lock_timeout = '5s' as $$
begin
  perform pg_advisory_xact_lock(1730, 0);
  return query update game.admission a set is_open = coalesce(p_open, a.is_open),
    max_live = coalesce(p_max_live, a.max_live) returning a.is_open, a.max_live;
end $$;

-- For an affected or abandoned match. Due transitions come first, so a match
-- that already ended keeps its result. Players see an ordinary cancellation.
create function game.cancel_match(p_lobby_id uuid) returns table (changed boolean, status text)
language plpgsql set search_path = '' set lock_timeout = '5s' as $$
declare ts timestamptz;
begin
  select l.status into status from game.lobbies l where l.id = p_lobby_id for update;
  if not found then return query select false, 'unknown'; return; end if;
  ts := clock_timestamp();
  perform game.advance(p_lobby_id, ts);
  select l.status into strict status from game.lobbies l where l.id = p_lobby_id;
  changed := status = 'playing';
  if changed then
    perform game.cancel(p_lobby_id, ts, 'OPERATOR_CANCELLED');
    status := 'cancelled';
  end if;
  return next;
end $$;

-- ---------------------------------------------------------------------------
-- Guest cleanup. Only postgres may delete Auth rows and it cannot pass that
-- on, so these two functions belong to it.
-- ---------------------------------------------------------------------------

-- Signing in, refreshing a session and every game request count as activity.
-- Any seat, including one kept for results, protects the account. The body is
-- quoted so that Auth can still change its own columns.
create function game.guest_is_idle(p_guest uuid, p_cutoff timestamptz) returns boolean
language sql volatile set search_path = '' as $$
  select exists (select from auth.users u where u.id = p_guest and u.is_anonymous
    and greatest(u.created_at, u.last_sign_in_at) < p_cutoff)
  and not exists (select from game.guest_activity a where a.guest_id = p_guest and a.last_seen_at >= p_cutoff)
  and not exists (select from auth.sessions s where s.user_id = p_guest
    and greatest(s.created_at, s.updated_at) >= p_cutoff)
  and not exists (select from game.members m where m.guest_id = p_guest)
$$;

-- Every game request first locks the guest's activity row, or inserts one that
-- locks the Auth row. Holding both here means a request in progress is skipped
-- and a later one waits, then finds no account.
create function game.delete_idle_guests(p_limit integer) returns table (removed integer, failed integer)
language plpgsql security definer set search_path = '' as $$
declare
  cutoff constant timestamptz := clock_timestamp() - interval '24 hours';
  guest uuid;
begin
  removed := 0;
  failed := 0;
  for guest in select u.id from auth.users u
    where u.is_anonymous and u.created_at < cutoff and game.guest_is_idle(u.id, cutoff)
  loop
    begin
      perform 1 from auth.users u where u.id = guest for update skip locked;
      continue when not found;
      perform 1 from game.guest_activity a where a.guest_id = guest for update skip locked;
      continue when not found and exists (select from game.guest_activity a where a.guest_id = guest);
      -- Look again now that nothing can change.
      continue when not game.guest_is_idle(guest, cutoff);
      delete from auth.users u where u.id = guest;
      removed := removed + 1;
    exception when others then
      failed := failed + 1;
      raise log 'Guest cleanup failed for one account with SQLSTATE %', sqlstate;
    end;
    exit when removed >= p_limit;
  end loop;
  return next;
end $$;

-- ---------------------------------------------------------------------------
-- Jobs. These run with the caller's rights and commit after every lobby or
-- batch. Each part has its own time limit and the next run carries on. A part
-- that breaks is counted and the rest still runs. The commits have to stay
-- outside the blocks that catch errors.
-- ---------------------------------------------------------------------------
create procedure game.each_lobby(p_step text, p_until timestamptz, inout p_done integer, inout p_failed integer)
language plpgsql as $$
declare
  visited uuid[] := array[]::uuid[];
  step record;
begin
  while cardinality(visited) < 500 and clock_timestamp() < p_until loop
    begin
      select * into step from game.job_step(p_step, visited);
    exception when others then
      p_failed := p_failed + 1;
      raise log 'Scheduled % stopped with SQLSTATE %', p_step, sqlstate;
      exit;
    end;
    exit when step.lobby_id is null;
    commit;
    visited := visited || step.lobby_id;
    p_done := p_done + 1;
    p_failed := p_failed + step.failed::integer;
  end loop;
end $$;

create procedure game.run_sweep() language plpgsql as $$
declare
  started constant timestamptz := clock_timestamp();
  until constant timestamptz := started + interval '20 seconds';
  done integer := 0;
  failed integer := 0;
begin
  call game.each_lobby('advance', until, done, failed);
  call game.each_lobby('expire', until, done, failed);
  perform game.record_run('sweep', started, done, failed);
  commit;
end $$;

create procedure game.run_purge() language plpgsql as $$
declare
  started constant timestamptz := clock_timestamp();
  until constant timestamptz := started + interval '25 seconds';
  done integer := 0;
  failed integer := 0;
  batch record;
begin
  call game.each_lobby('positions', until, done, failed);
  -- Before the lobbies, since deleting one detaches every receipt it still
  -- has. A large backlog leaves the last part of the run for them.
  loop
    begin
      select * into batch from game.purge_rows(5000);
    exception when others then
      failed := failed + 1;
      raise log 'Purging expired rows stopped with SQLSTATE %', sqlstate;
      exit;
    end;
    commit;
    done := done + batch.removed;
    exit when not batch.more or clock_timestamp() > started + interval '15 seconds';
  end loop;
  call game.each_lobby('delete', until, done, failed);
  -- pg_cron keeps its run history forever. Name our own jobs, since its policy
  -- would not hold back postgres.
  begin
    delete from cron.job_run_details where start_time < clock_timestamp() - interval '3 days'
      and command ~ '\mgame\.(run_|report_health)';
  exception when others then
    failed := failed + 1;
    raise log 'Purging the run history failed with SQLSTATE %', sqlstate;
  end;
  perform game.record_run('purge', started, done, failed);
  commit;
end $$;

-- One job, because pg_cron can skip a job that is due in the same second as
-- another. Ending matches on time comes first. Each half records its own run.
create procedure game.run_minute() language plpgsql as $$
begin
  call game.run_sweep();
  call game.run_purge();
end $$;

create procedure game.run_guests() language plpgsql as $$
declare
  started constant timestamptz := clock_timestamp();
  done integer := 0;
  batch record;
begin
  loop
    select * into batch from game.delete_idle_guests(200);
    commit;
    done := done + batch.removed;
    exit when batch.removed < 200 or clock_timestamp() > started + interval '40 seconds';
  end loop;
  perform game.record_run('guests', started, done, batch.failed);
end $$;

-- ---------------------------------------------------------------------------
-- Privileges and schedule
-- ---------------------------------------------------------------------------
revoke all on function game.set_admission(boolean,integer), game.cancel_match(uuid), game.guest_is_idle(uuid,timestamptz),
  game.delete_idle_guests(integer) from public, anon, authenticated, service_role;
revoke all on procedure game.each_lobby(text,timestamptz,integer,integer), game.run_sweep(), game.run_purge(),
  game.run_minute(), game.run_guests() from public, anon, authenticated, service_role;
revoke all on function api.start_match_v1(jsonb) from public, anon, authenticated;
grant execute on function api.start_match_v1(jsonb) to authenticated;

grant usage on schema game, cron to homierun_jobs;
grant execute on function game.job_step(text,uuid[]), game.purge_rows(integer), game.delete_idle_guests(integer),
  game.record_run(text,timestamptz,integer,integer), game.report_health() to homierun_jobs;
grant execute on procedure game.each_lobby(text,timestamptz,integer,integer), game.run_sweep(), game.run_purge(),
  game.run_minute(), game.run_guests() to homierun_jobs;

-- pg_cron runs a job as the role that scheduled it. Scheduling the same name
-- again replaces the job. It never runs two copies of one job at once.
set role homierun_jobs;
select cron.schedule('homierun-minute', '* * * * *', 'call game.run_minute()');
select cron.schedule('homierun-guests', '17 * * * *', 'call game.run_guests()');
select cron.schedule('homierun-health', '* * * * *', 'select game.report_health()');
set role postgres;
