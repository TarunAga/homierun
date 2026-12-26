// Reads the local test database directly. Only for arranging players and checking what the app must hide.
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

const config = readFileSync(new URL('../../../supabase/config.toml', import.meta.url), 'utf8')
const project = /^project_id = "([\w-]+)"/m.exec(config)?.[1]
if (!project) throw new Error('Could not read the local project ID.')

function query(sql: string) {
  return execFileSync('docker', ['exec', '-i', `supabase_db_${project}`, 'psql', '-U', 'postgres', '-d', 'postgres',
    '-XqAt', '-F', '\t', '-v', 'ON_ERROR_STOP=1'], { input: sql, encoding: 'utf8' })
    .trim().split('\n').filter(Boolean).map(line => line.trim().split('\t'))
}

function safe(id: string) {
  if (!/^[0-9a-f-]{36}$/.test(id)) throw new Error('Expected a lobby ID.')
  return id
}

/** Nickname to role, which no client may learn before the reveal. */
export function roles(lobbyId: string) {
  return new Map(query(`select m.nickname, a.role from game.assignments a
    join game.members m using (lobby_id, seat_id) where a.lobby_id = '${safe(lobbyId)}'`) as [string, string][])
}

/** Nickname to outcome, as recorded so far. */
export function outcomes(lobbyId: string) {
  return new Map(query(`select m.nickname, o.reason from game.outcomes o join game.matches g on g.id = o.match_id
    join game.members m on m.lobby_id = g.lobby_id and m.seat_id = o.seat_id
    where g.lobby_id = '${safe(lobbyId)}'`) as [string, string][])
}

/** Stored positions of every player in this lobby. */
export function storedFixes(lobbyId: string) {
  return Number(query(`select count(*) from game.latest_fixes f join game.matches g on g.id = f.match_id
    where g.lobby_id = '${safe(lobbyId)}'`)[0]![0])
}

/** Ages a waiting lobby past its lifetime, which otherwise takes half an hour. */
export function expire(lobbyId: string) {
  query(`update game.lobbies set expires_at = clock_timestamp() - interval '1 second' where id = '${safe(lobbyId)}'`)
}

/** Sets how many matches may run at once. One is the default, and these games run side by side. */
export function limitMatches(count: number) {
  query(`select game.set_admission(true, ${Math.trunc(count)})`)
}
