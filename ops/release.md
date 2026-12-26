# HomieRun staging and release

The [release workflow](../.github/workflows/release.yml) runs against a green `main` commit and serializes operations per target. Start with the [delivery plan](../plan.md#environments-and-delivery) and keep [all production gates](../plan.md#release-gates) closed until a maintainer records the required evidence.

## Provision the targets

1. Create separate Supabase projects for staging and production. Set the region, guest Auth, Turnstile, API schema, extension and scheduled job settings for the applicable game version. Record the project reference, backup retention, recovery owner and admission state. Use synthetic staging data.
2. Set up Cloudflare Workers with an active account `workers.dev` subdomain. The workflow deploys `homierun-staging` and `homierun-production` as separate Workers. Restrict each API token to its target account with Workers Scripts Write. Use separate accounts when the available Cloudflare token type can scope permissions only to the account. Keep release-specific preview URLs disabled.
3. Create GitHub environments named `staging` and `production`, each restricted to the protected `main` branch. Set maintainer reviewers and disallow self-approval for production. Protect `main` with required review and CI. Apply these settings before dispatching the workflow.
4. Use separate MapTiler browser keys and Turnstile site keys. Allow only the corresponding Worker origin on each provider. Set the paired Turnstile secret in its Supabase project. Confirm provider quotas and usage alerts before opening admission.

Set these four **repository variables** to the genuine project and app identities. The placeholders below are illustrative.

| Variable | Value |
| --- | --- |
| `STAGING_PROJECT_REF` | Staging Supabase project reference |
| `PRODUCTION_PROJECT_REF` | Distinct production Supabase project reference |
| `STAGING_ORIGIN` | `https://homierun-staging.<account-subdomain>.workers.dev` |
| `PRODUCTION_ORIGIN` | `https://homierun-production.<account-subdomain>.workers.dev` |

Configure the following values **inside each GitHub environment**.

| Name | Storage | Value |
| --- | --- | --- |
| `VITE_SUPABASE_URL` | Variable | `https://<project-ref>.supabase.co` for this target |
| `VITE_SUPABASE_PUBLISHABLE_KEY` | Variable | Target project's `sb_publishable_` key |
| `VITE_MAPTILER_KEY` | Variable | Target's origin-restricted browser key |
| `VITE_TURNSTILE_SITE_KEY` | Variable | Target's hostname-restricted site key |
| `CLOUDFLARE_ACCOUNT_ID` | Variable | Account owning this target's Worker |
| `CLOUDFLARE_API_TOKEN` | Secret | Target-scoped Wrangler token |
| `SUPABASE_DB_URL` | Secret | Percent-encoded session-pooler or direct Postgres URL using port 5432, database `postgres` and exactly `?sslmode=verify-full` |
| `SUPABASE_DB_CA_PEM` | Variable | Optional trusted CA PEM from the dashboard when the system trust store cannot verify the database endpoint |

The DB URL uses `postgres.<project-ref>` on the session pooler or `postgres` at `db.<project-ref>.supabase.co`. Use the hostname and port from the target's Connect dialog. The workflow sets `VITE_APP_ENV` from the selected target. W03 location diagnostics are compiled only for staging. The build rejects server-credential patterns, the other target's identity, production diagnostics markers, test files and any source of positions other than the browser's GPS. The deployment probe checks the Cloudflare account subdomain and verifies the target's publishable key against Supabase Auth settings. Keep private values in environment secrets and probe with sanitized evidence.

## Local dry run

From an isolated checkout using the pinned Node and npm versions, run `npm ci` and `node --test ops/release.test.mjs`. For the full Worker dry run, run one of the following.

```sh
RUN_WRANGLER_DRY_RUN=1 node --test ops/release.test.mjs
```

```powershell
$env:RUN_WRANGLER_DRY_RUN = '1'
node --test ops/release.test.mjs
Remove-Item Env:RUN_WRANGLER_DRY_RUN
```

The test builds both targets with synthetic browser settings, runs Wrangler deploy in dry-run mode and uses a local runtime to verify target identifiers, `/join` browser navigation, security headers and asset cache policy. It rebuilds `dist/` twice. For the database check, use a dedicated local Supabase project and ports. Run `supabase db reset --local`, `supabase db push --local --dry-run --skip-vault`, `supabase db push --local --skip-vault --yes`, and `supabase test db` with the lockfile CLI via `npx --no-install`. Check that the second application is up to date.

## Stage and promote

1. In Actions, dispatch **Release** on `main` with target `staging` and operation `plan`. The summary gives the pending migration versions. Review the SQL at that run's SHA and verify that old RPCs stay compatible with active clients. Review provisioning, Auth settings, backup availability and provider limits. Run a new plan if `main` advances or the remote migration history changes.
2. Dispatch **Release** on the same SHA using operation `deploy`. Paste the reviewed plan's commit into `reviewed_sha` and its exact comma-separated migration versions or `none` into `reviewed_migrations`. Provide the live commit SHA from that target's `/release.json` as `previous_sha`, or `first-release` for an empty Worker. A first release must use an uncreated Worker so the account check can establish absence.
3. The workflow checks target identity and migration history, applies and verifies migrations twice with seed and Vault changes excluded, rechecks the live client when present, then builds and deploys the new Worker. Check the run summary for commit, Worker version, ruleset, migration head, lockfile digest, actor and smoke result. Save the last known good Worker version ID for recovery.
4. A new project starts with admission closed, and a deployment never changes it. Open staging with `select * from game.set_admission(true);` in its SQL editor. Complete [T11](../plan.md#acceptance-tests) in staging. On iPhone Safari and Android Chrome, open a fresh HTTPS `/join` link and verify the page, geolocation and map load with attribution. Confirm the browser requests only the staging project and providers. Use synthetic participants to exercise the guest lobby and game RPCs. Reload and resume the same seat, disconnect and reconnect, then complete the rollback rehearsal below with the previous supported client. After the rehearsal, restore the candidate Worker version and confirm `/release.json` returns the staged SHA. The W00 preview can validate the SPA shell. The hosted game checks require the integrated app and services.
5. Record staging T11 and the other [release gates](../plan.md#release-gates) in a same-repository issue or PR comment with the candidate SHA, owner, date, sanitized results, prior client, backup recovery and admission-switch evidence. Keep production admission closed through deployment and private verification. Confirm it with `select is_open, max_live from game.admission;`. The file `supabase/seed.sql` opens local databases only. Never apply it to a hosted project.
6. Dispatch production `plan` from the same SHA. Review that target's pending SQL and compatibility separately. Dispatch production `deploy` with its own plan and previous SHA, the successful staging **deploy** run ID, and the evidence comment URL. The workflow verifies the run and checks that staging still serves the candidate. A maintainer reviews the evidence at the GitHub environment approval. Repeat staging for a newer `main` SHA before promotion.
7. Verify production HTTPS, QR join, access restrictions, map, session recovery, role reveal and scheduled cleanup via a private controlled match. That match needs admission open for a moment. Gather its players in a lobby first. In the SQL editor, run `select * from game.set_admission(true, 1);`, start the match, and at once run `select * from game.set_admission(false);`. The match plays on and nobody else can start one. `select game.health() -> 'admission';` must then show `"open": false` and `"live": 1`. If a stranger took the slot, close admission, cancel that match with `select * from game.cancel_match('<lobby ID>');` and try again. Open admission only after the launch checks pass. Record the final Worker version and which maintainer owns monitoring and recovery.

## Recover a deployment

- If a database plan or apply fails, halt before changing the Worker. Compare local and remote migration history against the release record from a protected shell. Use a reviewed forward migration to repair the state and repeat the plan. When data is corrupted, close admission and [restore a backup](#restore-a-backup) into an isolated project before a controlled cutover. Cancel compromised matches with `select * from game.cancel_match('<lobby ID>');` and confirm that expired location data is gone before reopening.
- If static assets, join, Auth, map, sync or session recovery regress after deploy, close admission if new matches could be affected. Pause further dispatches against that target and confirm no release job is active. In the Cloudflare dashboard, select the named target Worker and the recorded prior version. Use the version rollback action, or run the following with the chosen environment and its scoped credentials.

  ```sh
  npx --no-install wrangler rollback "$PREVIOUS_WORKER_VERSION" --env "$RELEASE_TARGET" --message "Restore last verified HomieRun release"
  ```

  Check the origin and prior SHA by running `node ops/smoke.mjs "$PREVIOUS_SHA"` with the target's public build configuration and `RELEASE_SHA` set to the checkout SHA. This checks the prior asset URLs, manifest and join deep link. Worker rollback leaves applied database migrations in place. A client from before [mystery boxes](../plan.md#mystery-boxes) or [snitching and taunts](../plan.md#snitching-and-taunts) cannot open a lobby or match that has them, so let those finish or cancel them first. For the staging rehearsal, keep a synthetic match in progress while rolling back to the previous version and finish it using that client. Also reload a guest session to verify recovery. If the older version cannot be rolled back in Cloudflare, rebuild its exact commit with the same target settings and redeploy **only the frontend** after confirming compatibility with the existing migration head. Run the same checks before reopening admission.

### Restore a backup

A restored copy includes the scheduled jobs. Within a minute of starting it ends overdue matches and deletes expired results, positions and idle guests, so do not use it as the reference for its own check.

1. Close admission on the source with `select * from game.set_admission(false);`. Take the reference counts from the source, not from the copy, and record the time and the backup's own timestamp.
2. Restore the backup into the isolated project. As soon as its database accepts connections, stop the jobs from the SQL editor. The second query must return no rows.

   ```sql
   set role homierun_jobs;
   select cron.unschedule(jobname) from cron.job where jobname like 'homierun-%';
   reset role;
   select jobname, username from cron.job where jobname like 'homierun-%';
   ```

   If a row remains under `postgres`, run the `select cron.unschedule` line again without changing role.
3. Close admission on the copy too, since the backup may have been taken while it was open. Read `select start_time, command, status from cron.job_run_details order by start_time desc limit 10;` to see whether any job ran on the copy first. Compare its counts with the reference, and allow for changes made after the backup and for rows that a job already removed. Check permissions.
4. At cutover, unschedule the jobs on the source in the same way, then schedule them on the copy. Use the fallback in [the W10 handoff](../handoffs/W10.md) instead if this project runs its jobs as `postgres`.

   ```sql
   set role homierun_jobs;
   select cron.schedule('homierun-minute', '* * * * *', 'call game.run_minute()');
   select cron.schedule('homierun-guests', '17 * * * *', 'call game.run_guests()');
   select cron.schedule('homierun-health', '* * * * *', 'select game.report_health()');
   reset role;
   ```

5. Wait two minutes. `select game.health();` must show recent runs and no alerts before you open admission. Delete the isolated project or the old source when it is no longer needed, because neither removes expired player data while its jobs are off.
