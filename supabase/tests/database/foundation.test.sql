-- Local-stack smoke test. W01 creates the game schemas and policies.
begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;
select plan(3);
select has_schema('auth', 'Auth is installed');
select has_table('auth', 'users', 'Guest accounts have a backing table');
select has_role('authenticated', 'Signed-in guests have a database role');
select * from finish();
rollback;
