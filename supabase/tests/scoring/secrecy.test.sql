begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
\ir fixtures.psql
select no_plan();

select clock_test.make_match(1, 5, '{"taggerCount":2}', '{1,2}');
select clock_test.make_match(2, 5, '{"roundSeconds":[300],"taggerCount":2}', '{1,2}');

-- Every player sends the same readings and commands. Metres is null for a
-- heartbeat without a reading. The trace covers catches, exits, poor and
-- missing GPS, retries, withdrawal, return, resume and a stale round.
create temporary table script(step serial, s numeric, op text, metres float8, accuracy float8, lag numeric, round integer, known bigint) on commit drop;
insert into script(s, op, metres, accuracy, lag, round, known) values
  (10, 'sync', null, 5, 0, null, 11), (30, 'sync', null, 5, 0, null, 11), (31, 'sync', 0, 5, 0, 1, 12),
  (34, 'sync', 0, 5, 0, 1, 12), (37, 'sync', 0, 5, 0, 1, null), (37.5, 'resume', null, 5, 0, null, null),
  (40, 'sync', 198, 5, 0, 1, 12), (43, 'sync', 206, 5, 0, 1, 12), (46, 'sync', 206, 5, 0, 1, 12), (49, 'sync', 206, 5, 0, 1, 11),
  (52, 'sync', 10, 13, 0, 1, 12), (55, 'repeat', 10, 5, 0, 1, 12), (56, 'repeat', 10, 5, 0, 1, 12), (58, 'sync', 10, 5, 12, 1, 12),
  (67, 'sync', null, 5, 0, 1, 12), (70, 'sync', 0, 5, 0, 1, 12), (72, 'stop', null, 5, 0, null, null), (73, 'sync', 0, 5, 2, 1, 12),
  (76, 'sync', null, 5, 0, 1, 12), (80, 'sync', 0, 5, 0, 1, 12), (81, 'stop', null, 5, 0, null, null), (83, 'sync', 0, 5, 0, 1, 12),
  (84, 'sync', 0, 5, 0, 2, 12), (85, 'sync', 0, 5, 0, null, 12), (200, 'sync', null, 5, 0, 1, 12), (326, 'sync', 206, 5, 0, 1, 12),
  (329.999, 'sync', 206, 5, 0, 1, 12), (329.999, 'resume', null, 5, 0, null, null);

-- Play the script from every seat in an undone trial. Vary who tags and what
-- has secretly happened before the first reading.
create function pg_temp.observe(k integer, p_taggers integer[], p_hidden text, p_until numeric default 330) returns jsonb
language plpgsql as $$
declare
  log jsonb := '[]';
  outs text;
  x record;
  i integer;
  reading jsonb;
begin
  -- The engine cannot rewrite assignments, so choose the roles as the owner.
  perform set_config('role', 'none', true);
  update game.assignments set role = case when seat_id = any(select clock_test.seat(k, t) from unnest(p_taggers) t)
    then 'tagger' else 'hider' end where lobby_id = clock_test.lobby(k);
  perform set_config('role', 'homierun_engine', true);
  for x in select * from script where s < p_until order by step loop
    if x.s = 31 then
      if p_hidden in ('caught', 'disqualified') then
        perform clock_test.eliminate(k, t, 1, p_hidden) from generate_series(1, 5) t where t <> all(p_taggers);
      elsif p_hidden = 'one out' then
        perform clock_test.eliminate(k, max(t), 1) from generate_series(1, 5) t where t <> all(p_taggers);
      elsif p_hidden = 'gaps' then
        update game.coverage set insufficient = true
          where match_id = (select id from game.matches where lobby_id = clock_test.lobby(k));
      end if;
    end if;
    for i in 1..5 loop
      reading := case when x.metres is not null then scoring_test.fix(k, x.s - x.lag, x.metres, x.accuracy,
        case x.op when 'repeat' then scoring_test.uuid(6, i) else gen_random_uuid() end) end;
      log := log || jsonb_build_object('step', x.step, 'seat', i, 'reply', case x.op
        when 'stop' then scoring_test.stop(k, i, x.s, 1)
        when 'resume' then scoring_test.act('resume_v1', k, i, x.s, '{}')
        else scoring_test.sync(k, i, x.s, reading, x.round, x.known) end);
    end loop;
  end loop;
  outs := coalesce(scoring_test.outcomes(k), 'none');
  raise exception using errcode = 'HR999', message = jsonb_build_object('log', log, 'outcomes', outs,
    'reveal', (select jsonb_agg(scoring_test.sync(k, t, 330, null, null) order by t) from generate_series(1, 5) t))::text;
exception when sqlstate 'HR999' then return sqlerrm::jsonb;
end $$;

create temporary table trial(k integer, taggers integer[], hidden text, seen jsonb) on commit drop;
grant all on script, trial to homierun_engine;
set local role homierun_engine;
insert into trial select k, taggers, hidden, pg_temp.observe(k, taggers, hidden)
  from generate_series(1, 2) k
  cross join (values ('{1,2}'::integer[]), ('{3,5}')) t(taggers)
  cross join unnest(array['nothing', 'caught', 'disqualified', 'one out', 'gaps']) hidden;
reset role;

select is((select count(*) from trial, jsonb_array_elements(seen -> 'log') e where e -> 'reply' -> 'ok' is null), 0::bigint, 'Every step was answered');
select is((select array_agg(distinct jsonb_array_length(seen -> 'log')) from trial), array[140], '28 steps from 5 seats in every trial');
select cmp_ok((select count(distinct seen ->> 'outcomes') from trial), '>=', 4::bigint, 'The hidden outcomes really differ');
select is(seen ->> 'outcomes', '03 caught, 04 caught, 05 caught', 'The trace itself eliminates every hider')
  from trial where k = 1 and taggers = '{1,2}' and hidden = 'nothing';

-- The same seat sees the same replies whatever it is and whatever happened.
select is(t.seen -> 'log', base.seen -> 'log', format('%s rounds, taggers %s, hidden %s: identical replies',
    case t.k when 1 then 'Five' else 'No later' end, t.taggers, t.hidden))
  from trial t join trial base on base.k = t.k and base.taggers = '{1,2}' and base.hidden = 'nothing' order by t.k, t.taggers, t.hidden;
-- Within one match, every seat sees the same apart from its own ID.
select is((select count(distinct (e ->> 'step', (e -> 'reply') #- '{snapshot,selfSeatId}')) from jsonb_array_elements(t.seen -> 'log') e), 28::bigint,
  format('Match %s, taggers %s, hidden %s: seats are indistinguishable', t.k, t.taggers, t.hidden)) from trial t;
-- Nothing in any sealed reply names a secret field, and the revision is flat.
select is((select count(*) from trial, jsonb_array_elements(seen -> 'log') e
  where (e -> 'reply')::text ~ '"(role|outcome|eligible|result|winner|insufficient|tagger[A-Z]?[a-z]*Id|fixId|accuracyM|position)"'), 0::bigint,
  'No sealed reply has a secret field');
select is((select array_agg(distinct (e #>> '{reply,revision}')::integer) from trial, jsonb_array_elements(seen -> 'log') e
  where (e ->> 'step')::integer > 1 and e -> 'reply' ? 'revision'), array[12], 'One revision through round one');
select is((select string_agg(distinct coalesce(e #>> '{reply,tracking}', e #>> '{reply,code}', 'null'), ' ') from trial, jsonb_array_elements(seen -> 'log') e),
  (select string_agg(w, ' ' order by w) from unnest(array['good', 'weak', 'stale', 'off', 'null', 'PHASE_CHANGED']) w), 'The script reaches every kind of reply');

-- At the deadline the roles and outcomes arrive together, so the comparison above can fail.
select is((select count(distinct seen -> 'reveal') from trial where k = 1 and hidden = 'nothing'), 2::bigint, 'The reveal differs by role');
select ok(bool_and(r #>> '{snapshot,phase}' = case when k = 2 or hidden <> 'gaps' then 'finished' else r #>> '{snapshot,phase}' end
    and (r #> '{snapshot,roster,0}') ? 'role'), 'The reveal carries roles') from trial, jsonb_array_elements(seen -> 'reveal') r;
select * from finish();
rollback;
