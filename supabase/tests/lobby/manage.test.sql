begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select no_plan();
\ir support.psql

create temporary table a on commit drop as select pg_temp.lobby(1, 1, 2, 3, 4) as id;
create function pg_temp.a() returns uuid language sql as $$ select id from a $$;
create function pg_temp.act(p_guest integer, p_action text, p_patch jsonb default '{}') returns jsonb language sql as
  $$ select pg_temp.manage(pg_temp.a(), p_guest, p_action, p_patch) $$;
create function pg_temp.code(p_reply jsonb) returns text language sql as
  $$ select coalesce(p_reply ->> 'code', 'OK') $$;
create function pg_temp.make_ready() returns void language sql as $$
  update game.members m set ready_version = l.settings_version, ready_fix_at = clock_timestamp()
  from game.lobbies l where l.id = m.lobby_id and l.id = pg_temp.a() $$;
create temporary table before on commit drop as select pg_temp.lobby_state() as state;

-- Shapes and permissions
select is(pg_temp.act(1, action, patch::jsonb), '{"ok":false,"code":"INVALID_INPUT"}', action || ' rejects ' || patch) from (values
  ('promote', '{}'), ('cancel', '{"action":null}'), ('cancel', '{"settings":{}}'), ('cancel', '{"actor":1}'),
  ('cancel', '{"settingsVersion":-1}'), ('cancel', '{"settingsVersion":1.5}'), ('cancel', '{"settingsVersion":1e400}'),
  ('leave', '{"settingsVersion":"1"}'), ('leave', '{"settingsVersion":null}'), ('leave', '{"targetSeatId":"10000000-0000-4000-8000-000000000001"}'), ('transfer_leader', '{}'),
  ('remove_member', '{"targetSeatId":"x"}'), ('rotate_invite', '{}'),
  ('rotate_invite', '{"inviteToken":"abababababababababababababababab","joinCode":"bad"}'),
  ('replace_settings', '{}'), ('replace_settings', '{"settings":{}}')) t(action, patch);
select is(pg_temp.act(2, action, patch) ->> 'code', 'FORBIDDEN', 'Only the leader may ' || action) from (values
  ('replace_settings', jsonb_build_object('settings', pg_temp.settings())), ('rotate_invite', pg_temp.invite(9)),
  ('remove_member', jsonb_build_object('targetSeatId', pg_temp.seat(pg_temp.a(), 3))),
  ('transfer_leader', jsonb_build_object('targetSeatId', pg_temp.seat(pg_temp.a(), 2))), ('cancel', '{}')) t(action, patch);
select is(pg_temp.act(1, 'leave') ->> 'code', 'FORBIDDEN', 'The leader transfers or cancels instead of leaving');
select is(pg_temp.act(1, action, jsonb_build_object('targetSeatId', pg_temp.seat(pg_temp.a(), 1))) ->> 'code',
  'INVALID_INPUT', 'No ' || action || ' on the leader itself') from unnest(array['remove_member', 'transfer_leader']) action;
select is(pg_temp.act(1, action, '{"targetSeatId":"10000000-0000-4000-8000-000000000001"}') ->> 'code',
  'STALE_VERSION', 'Refetch after ' || action || ' on an unknown seat') from unnest(array['remove_member', 'transfer_leader']) action;
select is(pg_temp.act(1, action, patch || '{"settingsVersion":2}') ->> 'code', 'STALE_VERSION', action || ' needs the current version')
  from (values ('replace_settings', jsonb_build_object('settings', pg_temp.settings())), ('rotate_invite', pg_temp.invite(9)),
  ('remove_member', jsonb_build_object('targetSeatId', pg_temp.seat(pg_temp.a(), 3)))) t(action, patch);
select is(pg_temp.act(1, 'replace_settings', jsonb_build_object('settings', pg_temp.settings(
  '{"parkOutline":{"type":"Polygon","coordinates":[[[1,1],[1,1.01],[1.01,1.01],[1,1]]]}}'))),
  '{"ok":false,"code":"INVALID_INPUT"}', 'Well-formed settings with an unusable outline');
select is(pg_temp.lobby_state(), state, 'Rejected commands change nothing and keep no claim') from before;

-- Settings
select pg_temp.make_ready();
create temporary table edit on commit drop as select jsonb_build_object('requestId', gen_random_uuid(),
  'settings', pg_temp.settings('{"startRadiusM":3000,"dispersalSeconds":90}')) as patch;
select ok((reply ->> 'ok')::boolean and (reply #>> '{snapshot,settingsVersion}')::integer = 2
  and reply #>> '{snapshot,settings,startRadiusM}' = '3000', 'Replace settings')
  from edit cross join lateral (select pg_temp.act(1, 'replace_settings', patch) as reply) r;
select is((select count(*) from game.members where lobby_id = pg_temp.a() and ready_version is null and ready_fix_at is null),
  4::bigint, 'New settings clear all readiness');
select is(pg_temp.act(1, 'replace_settings', patch || '{"settingsVersion":1}') #>> '{snapshot,settingsVersion}', '2',
  'A retry returns current state without a second change') from edit;
select is(pg_temp.act(1, 'replace_settings', patch || '{"settingsVersion":2}') ->> 'code', 'REQUEST_CONFLICT',
  'The same request with another version conflicts') from edit;
select is((select settings_version from game.lobbies where id = pg_temp.a()), 2, 'One settings change');

-- Rotation
create temporary table revision on commit drop as select revision as at from game.lobbies where id = pg_temp.a();
create temporary table other on commit drop as select pg_temp.lobby(5, 10) as id;
select is(pg_temp.act(1, 'rotate_invite', patch), '{"ok":false,"code":"INVITE_UNAVAILABLE"}', 'Rotation collides on ' || label)
  from (values (pg_temp.invite(6) || (pg_temp.invite(5) - 'joinCode'), 'a token'),
    (pg_temp.invite(6) || (pg_temp.invite(5) - 'inviteToken'), 'a code'), (pg_temp.invite(5), 'both'),
    (pg_temp.invite(6) || (pg_temp.invite(1) - 'joinCode'), 'its own old token'),
    (pg_temp.invite(6) || (pg_temp.invite(1) - 'inviteToken'), 'its own old code')) t(patch, label);
select is(pg_temp.code(pg_temp.rpc(5, 'join_lobby_v1', pg_temp.join_input('Fern', 1))), 'OK', 'The old invite survives a failed rotation');
select is(pg_temp.code(pg_temp.act(1, 'rotate_invite', pg_temp.invite(2))), 'OK', 'Rotate with fresh material');
select is(pg_temp.code(pg_temp.rpc(6, 'join_lobby_v1', input)), 'INVITE_UNAVAILABLE', 'The old ' || label || ' stops working')
  from (values (pg_temp.join_input('Gorse', 1), 'token'), (pg_temp.join_by_code('Gorse', 1), 'code')) t(input, label);
select is(pg_temp.code(pg_temp.rpc(6, 'join_lobby_v1', pg_temp.join_by_code('Gorse', 2))), 'OK', 'The new code works');
select is(l.revision, r.at + 2, 'Two joins are public changes, a rotation is not') from game.lobbies l, revision r where l.id = pg_temp.a();

-- Removal
create temporary table removed on commit drop as select pg_temp.seat(pg_temp.a(), 3) as seat, gen_random_uuid() as request;
create temporary table rejoin on commit drop as select pg_temp.join_input('Guest 3', 2) as input;
select is(pg_temp.code(pg_temp.rpc(3, 'join_lobby_v1', input)), 'OK', 'A member re-enters before removal') from rejoin;
select is(pg_temp.code(pg_temp.act(1, 'remove_member', jsonb_build_object('targetSeatId', seat, 'requestId', request))), 'OK', 'Remove a member') from removed;
select is_empty('select * from game.members where guest_id = pg_temp.guest(3)', 'Delete the removed seat');
select ok(invite_digest is null and code_digest is null, 'Removal revokes the invite at once') from game.lobbies where id = pg_temp.a();
select is(pg_temp.code(pg_temp.rpc(3, 'join_lobby_v1', pg_temp.join_input('Guest 3', 2))), 'INVITE_UNAVAILABLE', 'A removed member cannot return on the old invite');
select is(pg_temp.rpc(3, 'join_lobby_v1', input), '{"ok":false,"code":"NOT_MEMBER"}', 'Replaying an old join gives a removed member nothing') from rejoin;
select is(pg_temp.code(pg_temp.act(1, 'remove_member', jsonb_build_object('targetSeatId', seat, 'requestId', request))), 'OK', 'Retry the removal') from removed;

select is(pg_temp.act(1, 'rotate_invite', patch), '{"ok":false,"code":"INVITE_UNAVAILABLE"}', 'Never reissue ' || label)
  from (values (pg_temp.invite(2), 'a revoked invite'), (pg_temp.invite(3) || (pg_temp.invite(2) - 'joinCode'), 'a revoked token'),
    (pg_temp.invite(3) || (pg_temp.invite(2) - 'inviteToken'), 'a revoked code'), (pg_temp.invite(1), 'an invite from before a rotation')) t(patch, label);
select is(pg_temp.code(pg_temp.rpc(3, 'create_lobby_v1', pg_temp.create_input('Guest 3', 2))), 'INVITE_UNAVAILABLE',
  'A revoked link cannot be made to open another lobby');
select results_eq('select digest from game.revoked_invites where lobby_id = pg_temp.a() order by digest', $$select game.invite_digest(kind, value)
  from unnest(array[1, 2]) i cross join lateral jsonb_each_text(pg_temp.invite(i)) as t(kind, value) order by 1$$, 'Remember digests only');

-- Transfer
select is(pg_temp.code(pg_temp.act(1, 'rotate_invite', pg_temp.invite(3))), 'OK', 'Issue a new invite after removal');
create temporary table transfer on commit drop as
  select jsonb_build_object('requestId', gen_random_uuid(), 'targetSeatId', pg_temp.seat(pg_temp.a(), 2)) as patch;
select is(pg_temp.act(1, 'transfer_leader', patch) #>> '{snapshot,leaderSeatId}', patch ->> 'targetSeatId', 'Transfer leadership') from transfer;
select is(pg_temp.code(pg_temp.rpc(7, 'join_lobby_v1', pg_temp.join_input('Hazel', 3))), 'INVITE_UNAVAILABLE', 'Transfer revokes the invite');
select is(pg_temp.code(pg_temp.act(2, 'rotate_invite', pg_temp.invite(3))), 'INVITE_UNAVAILABLE', 'The new leader cannot reissue it either');
select is(pg_temp.code(pg_temp.act(1, 'transfer_leader', patch)), 'OK', 'The old leader may retry the transfer') from transfer;
select is(pg_temp.code(pg_temp.act(1, 'cancel')), 'FORBIDDEN', 'The old leader has no leader rights');
select is(pg_temp.code(pg_temp.act(2, 'rotate_invite', pg_temp.invite(4))), 'OK', 'The new leader issues an invite');

-- Leave. A browser that missed a settings change can still get out.
create temporary table leaving on commit drop as select jsonb_build_object('requestId', gen_random_uuid(), 'settingsVersion', 1) as patch;
select is(pg_temp.act(1, 'leave', patch) - 'serverNow', '{"ok":true,"deadline":null,"revision":null,"tracking":null,"snapshot":null}',
  'Leave with a bare receipt') from leaving;
select is_empty('select * from game.members where guest_id = pg_temp.guest(1)', 'Delete the departed seat');
select is(pg_temp.act(1, 'leave', patch) - 'serverNow', '{"ok":true,"deadline":null,"revision":null,"tracking":null,"snapshot":null}',
  'Retry leaving after membership is gone') from leaving;
select is(pg_temp.code(pg_temp.act(1, 'leave')), 'NOT_MEMBER', 'A new leave command is refused');
select is(pg_temp.code(pg_temp.act(12, 'leave', patch)), 'NOT_MEMBER', 'Another guest cannot use that receipt') from leaving;
select is(pg_temp.code(pg_temp.rpc(1, 'join_lobby_v1', pg_temp.join_input('Guest 1', 4))), 'OK', 'Leaving keeps the invite and frees the name');

-- Cancel, also from an outdated page
create temporary table cancelling on commit drop as select jsonb_build_object('requestId', gen_random_uuid(), 'settingsVersion', 1) as patch;
create temporary table live on commit drop as select revision from game.lobbies where id = pg_temp.a();
create temporary table closed on commit drop as select pg_temp.act(2, 'cancel', patch) as reply from cancelling;
select ok((reply ->> 'ok')::boolean and reply #>> '{snapshot,phase}' = 'cancelled' and reply #>> '{snapshot,lobbyId}' = pg_temp.a()::text
  and reply #>> '{snapshot,selfSeatId}' = pg_temp.seat(pg_temp.a(), 2)::text and reply -> 'deadline' = 'null'
  and (reply ->> 'revision')::bigint > live.revision and not reply -> 'snapshot' ? 'settings', 'Cancel returns the closed lobby') from closed, live;
select ok(l.status = 'cancelled' and l.settings is null and l.invite_digest is null and l.revision > live.revision
  and not exists (select from game.members where lobby_id = l.id and participating), 'Purge settings and release every guest')
  from game.lobbies l, live where l.id = pg_temp.a();
select is_empty('select * from game.revoked_invites where lobby_id = pg_temp.a()', 'Purge revoked digests with the settings');
select is(pg_temp.act(2, 'cancel', patch) - 'serverNow', '{"ok":true,"deadline":null,"revision":null,"tracking":null,"snapshot":null}',
  'A retry returns a bare receipt') from cancelling;
select is(pg_temp.act(2, 'cancel', '{"settingsVersion":2}') ->> 'code', 'PHASE_CHANGED', 'A closed lobby takes no commands');
select is(pg_temp.code(pg_temp.rpc(8, 'join_lobby_v1', pg_temp.join_input('Iris', 4))), 'INVITE_UNAVAILABLE', 'A cancelled lobby has no invite');
select isnt(pg_temp.lobby(7, 2, 1), null, 'Its members can play again');
set constraints all immediate;
set constraints all deferred;
delete from game.lobbies where id = pg_temp.a();
select is(pg_temp.act(2, 'cancel', patch) ->> 'ok', 'true', 'The receipt outlives the lobby') from cancelling;

-- Expiry and play. Thirty idle minutes close a lobby that is younger than two hours.
create temporary table idle on commit drop as select pg_temp.lobby(14, 27, 28) as id;
create function pg_temp.pass(p_time interval) returns void language sql as $$
  update game.lobbies set created_at = created_at - p_time, last_active_at = last_active_at - p_time,
    expires_at = expires_at - p_time where id = (select id from idle) $$;
select pg_temp.pass('29 minutes');
select is(pg_temp.code(pg_temp.manage(id, 27, 'rotate_invite', pg_temp.invite(15))), 'OK', 'Still open after 29 idle minutes') from idle;
select is(l.expires_at, l.last_active_at + interval '30 minutes', 'Activity allows another 30 minutes') from game.lobbies l join idle using (id);
select pg_temp.pass('30 minutes');
select is(pg_temp.code(pg_temp.manage(id, 27, 'rotate_invite', pg_temp.invite(16))), 'PHASE_CHANGED', 'Closed after 30 idle minutes') from idle;
select is(l.status, 'cancelled', 'The idle lobby is cancelled') from game.lobbies l join idle using (id);
create temporary table b on commit drop as select pg_temp.lobby(8, 20, 21, 22) as id;
update game.lobbies l set created_at = clock_timestamp() - interval '119 minutes' from b where l.id = b.id;
select is(pg_temp.code(pg_temp.manage(id, 20, 'rotate_invite', pg_temp.invite(9))), 'OK', 'Activity extends the lobby') from b;
select is(l.expires_at, l.created_at + interval '2 hours', 'Never beyond two hours') from game.lobbies l join b using (id);
update game.lobbies l set expires_at = clock_timestamp() from b where l.id = b.id;
select is(pg_temp.code(pg_temp.manage(id, 20, 'rotate_invite', pg_temp.invite(10))), 'PHASE_CHANGED', 'An expired lobby closes instead') from b;
select is(l.status, 'cancelled', 'The due expiry commits with the error') from game.lobbies l join b using (id);

create temporary table c on commit drop as select pg_temp.lobby(11, 23, 24, 25) as id;
select pg_temp.start(id) from c;
select is(count(*), 2::bigint, 'Starting revokes the invite') from game.revoked_invites r join c on r.lobby_id = c.id;
select is(pg_temp.code(pg_temp.manage(id, 23, action, patch)), 'PHASE_CHANGED', 'No ' || action || ' during play') from c cross join lateral (values
  ('replace_settings', jsonb_build_object('settings', pg_temp.settings())), ('rotate_invite', pg_temp.invite(12)),
  ('remove_member', jsonb_build_object('targetSeatId', pg_temp.seat(c.id, 24))),
  ('transfer_leader', jsonb_build_object('targetSeatId', pg_temp.seat(c.id, 24))), ('cancel', '{}')) t(action, patch);
select is(pg_temp.code(pg_temp.manage(id, 24, 'leave')), 'PHASE_CHANGED', 'No leaving during play') from c;
select is(pg_temp.code(pg_temp.rpc(26, 'join_lobby_v1', pg_temp.join_input('Guest 24', 11))), 'INVITE_UNAVAILABLE',
  'A new guest cannot claim a name after start');
select is(pg_temp.code(pg_temp.rpc(24, 'create_lobby_v1', pg_temp.create_input('Juniper', 13))), 'FORBIDDEN', 'No second lobby during play');
-- A rejected command still commits the transition that was due.
create temporary table late on commit drop as select pg_temp.lobby(17, 30, 31, 32) as id;
select pg_temp.start(id, '40 seconds') from late;
select is(pg_temp.code(pg_temp.manage(id, 30, 'replace_settings', jsonb_build_object('settings', pg_temp.settings()))),
  'PHASE_CHANGED', 'Reject a command after the dispersal deadline') from late;
select ok(m.phase = 'active' and m.round_index = 1 and m.deadline = r.ends_at, 'The due round starts despite the rejection')
  from late join game.matches m on m.lobby_id = late.id join game.rounds r on r.match_id = m.id and r.round_index = 1;
set constraints all immediate;
select * from finish();
rollback;
