// T11, local part: applies every migration to an empty database twice, then once more on top, and compares the schema.
// Resets the local test database. Usage, from the project root: node tests/api/live/migrations.mjs
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const root = join(import.meta.dirname, '../../..')
const project = /^project_id = "([\w-]+)"/m.exec(readFileSync(join(root, 'supabase/config.toml'), 'utf8'))?.[1]
const cli = [join(root, 'node_modules/supabase/dist/supabase.js')]
const supabase = (...args) => execFileSync(process.execPath, [...cli, ...args], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
const query = sql => execFileSync('docker', ['exec', '-i', `supabase_db_${project}`, 'psql', '-U', 'postgres', '-d', 'postgres',
  '-XqAt', '-v', 'ON_ERROR_STOP=1'], { input: sql, encoding: 'utf8' }).trim().split('\n')

/** One line for each thing the migrations define. */
const schema = () => query(`with ours as (select oid, nspname from pg_namespace where nspname in ('game', 'api'))
  select 'schema ' || nspname || ' ' || coalesce(nspacl::text, '') from pg_namespace where nspname in ('game', 'api')
  union all select concat_ws(' ', 'function', nspname, proname, proowner::regrole, proacl, md5(pg_get_functiondef(p.oid)))
    from pg_proc p join ours on ours.oid = pronamespace
  union all select concat_ws(' ', 'relation', nspname, relname, relkind, relowner::regrole, relacl, relrowsecurity, relforcerowsecurity)
    from pg_class c join ours on ours.oid = relnamespace
  union all select concat_ws(' ', 'column', attrelid::regclass, attname, format_type(atttypid, atttypmod), attnotnull, attacl,
      pg_get_expr(adbin, adrelid)) from pg_attribute join pg_class c on c.oid = attrelid join ours on ours.oid = relnamespace
      left join pg_attrdef on adrelid = attrelid and adnum = attnum where attnum > 0 and not attisdropped
  union all select concat_ws(' ', 'constraint', conrelid::regclass, conname, pg_get_constraintdef(c.oid))
    from pg_constraint c join ours on ours.oid = connamespace
  union all select concat_ws(' ', 'index', pg_get_indexdef(indexrelid)) from pg_index join pg_class c on c.oid = indexrelid
    join ours on ours.oid = relnamespace
  union all select concat_ws(' ', 'policy', tablename, policyname, roles, cmd, qual, with_check) from pg_policies where schemaname in ('game', 'api')
  union all select concat_ws(' ', 'trigger', tgrelid::regclass, pg_get_triggerdef(t.oid)) from pg_trigger t join pg_class c on c.oid = tgrelid
    join ours on ours.oid = relnamespace where not tgisinternal
  union all select concat_ws(' ', 'job', jobname, schedule, username, active, command) from cron.job
  union all select concat_ws(' ', 'role', rolname, rolsuper, rolbypassrls, rolcanlogin) from pg_roles where rolname like 'homierun%'
  order by 1`)

const versions = readdirSync(join(root, 'supabase/migrations')).map(name => name.split('_')[0]).sort()
const applied = () => query('select version from supabase_migrations.schema_migrations order by 1')
const pass = label => console.log('PASS:', label)

supabase('db', 'reset', '--local')
const first = schema()
assert.ok(first.length > 100, 'Expected the whole game schema.')
assert.deepEqual(applied(), versions)
pass(`${versions.length} migrations apply to an empty database`)

supabase('migration', 'up', '--local')
assert.deepEqual(applied(), versions)
assert.deepEqual(schema(), first)
pass('applying them again changes nothing')

supabase('db', 'reset', '--local')
assert.deepEqual(schema(), first)
pass(`a second empty database ends up with the same ${first.length} definitions`)
