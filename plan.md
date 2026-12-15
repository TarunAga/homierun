# HomieRun implementation plan

**Status** · Ready for contributor review. The repo currently contains the game concept and this plan. The app and hosting still need to be set up.

HomieRun is a multiplayer game of tag that runs in a phone browser. Friends meet in one outdoor area, scan a lobby QR code, and play inside a shrinking boundary. The first release is for small, trusted groups on iOS Safari and Android Chrome.

## Game rules and MVP decisions

| Rule | First release |
| --- | --- |
| Join | The leader creates a lobby. Players scan its QR code with their phone camera or enter the short code manually, choose a display name, and grant location access when getting ready. The QR is the lobby invite. Each browser gets a guest identity for rejoining. |
| Start | The leader chooses `n` taggers for `m` ready players, with `1 ≤ n < m`. Start with 3–20 players per lobby. The server selects the taggers once, uniformly at random. Late joins are closed after start. Existing players can reconnect on the same browser. |
| Secret roles | Only the server knows the taggers during round one, including when the leader is playing. Proximity and boundary rules still run. The game publishes the role reveal and round-one eliminations together at the first deadline. The same taggers continue for the rest of the match. |
| Round lengths | Default to 5, 4, 3, 2, and 1 minute, in order. The leader can enter a custom list of 1–10 round durations, each 30 seconds to 15 minutes, with up to 60 minutes of active play. Settings lock at start. |
| Catch distance | The leader sets the distance in meters. Start field testing at 25 m, with a provisional 15–100 m setting range. A hider within range of an eligible tagger is caught when the server confirms the proximity. Caught players sit out the rest of the match. |
| Boundary | The leader places a circular zone on the map and sets its starting radius and shrink percentage. Keep the same center and shrink the radius each round. A 200 m starting radius and 15% shrink per round are initial settings to test, with a 50 m minimum radius. Warn the leader if their settings prevent the zone from shrinking every round and require an adjustment before starting. |
| Round transition | Between rounds, show the next boundary and give players 10 seconds to move into it. Catch and boundary checks resume with the new round. A hider with a confirmed position outside the active boundary is disqualified. Taggers outside the active zone cannot score catches. |
| Results | Every active hider with verified location coverage at the end survives. Taggers win when all hiders are confirmed caught or disqualified. If nobody survives and at least one hider's outcome is unverified due to missing tracking, show an incomplete match. End early when all hiders are eliminated after the first reveal, or finish at the final deadline. |

The circular zone, GPS thresholds, intermission, and win conditions above are proposed defaults for the first playtest. Adjust them in this plan as the group tests the game. Native apps, arbitrary boundaries, background tracking, public matchmaking, chat, and leaderboards are outside the first release.

## Player flow

1. **Leader** · Create a lobby, choose the zone and settings, share the QR, and start when the roster is ready. A leader disconnect after start does not pause the match.
2. **Player** · Open the invite on a phone, enter a name, read how location is used, and start the readiness check. Show clear actions for blocked permissions, poor GPS accuracy, and weak connectivity.
3. **Live match** · Show the active boundary, the player's own position, the server-synced timer, and tracking status. Show the next zone during intermission. Reveal roles at the first deadline and show outcomes as they happen in later rounds.
4. **Results** · Show survivors, catches, disqualifications, and any unverified outcomes. Offer a return to the home screen and a new lobby.

## Stack and architecture

| Layer | Choice |
| --- | --- |
| Web app | React, TypeScript, Vite, npm, and React Router. Use a small client-side app with routes for home, join, lobby, match, and results. |
| Location and map | Browser `watchPosition()` for GPS. MapLibre GL JS renders a MapTiler basemap and zone overlays. Render invite QR codes with `qrcode`. |
| Guest identity | Supabase anonymous sign-in. Use the session's user ID for membership and rejoin. Enable CAPTCHA and sign-in throttling for remotely accessible environments. |
| Game backend | Supabase Postgres with PostGIS. Database functions exposed as RPCs validate state changes and make timing, distance, and eligibility decisions in one transaction. |
| Live updates | Supabase Realtime sends changes to a lobby revision row. Clients use the revision to fetch an authorized state snapshot and refetch after reconnects or deadlines. |
| Hosting | Cloudflare Workers static assets and Workers Builds for the HTTPS web app. Supabase hosts Auth, Postgres, Realtime, and the cleanup job. The first release needs no custom app server or long-running game process. |
| Verification | Vitest for TypeScript logic, pgTAP for SQL rules and access policies, Playwright for multi-player browser flows, and GitHub Actions for pull-request checks. |

```mermaid
flowchart LR
    Site[Cloudflare Workers static assets] --> Phone[Phone browser]
    Phone -->|Guest session| Auth[Supabase Auth]
    Phone -->|Authenticated commands and snapshots| RPC[Postgres functions and PostGIS]
    RPC -->|Lobby revision| Live[Supabase Realtime]
    Live -->|Refetch state| Phone
    Tiles[MapTiler basemap] --> Phone
```

Put the authority in Postgres so a refresh, a disconnected leader, or multiple phones reaching the timer at once cannot create conflicting outcomes. SQL concentrates the game rules in one place, so keep the functions small and use database tests for changes to them. Revisit the design if per-lobby transaction locks or Realtime fan-out become bottlenecks. [MDN geolocation](https://developer.mozilla.org/en-US/docs/Web/API/Geolocation/watchPosition) · [Supabase anonymous sign-in](https://supabase.com/docs/guides/auth/auth-anonymous) · [PostGIS on Supabase](https://supabase.com/docs/guides/database/extensions/postgis) · [Supabase Realtime](https://supabase.com/docs/guides/realtime/postgres-changes)

### Data and API contracts

| Data | Purpose |
| --- | --- |
| `lobbies` and `memberships` | Lobby code, leader, settings, guest IDs, display names, readiness, and roster lock. Use a separate random invite token for the QR and rate-limit short-code lookups. |
| `matches` and `rounds` | Frozen settings, current phase, round number, center and radius per round, and server start and end times. States progress through waiting, active round, intermission, and finished. |
| `assignments` and `outcomes` | Server-only tagger selection and eligibility, catches, disqualifications, and final results. An elimination is permanent for the match. |
| `latest_locations` and `rule_evidence` | Private recent fixes, accuracy, timestamps, short-lived proximity and boundary evidence, and tracking coverage. |
| `lobby_revisions` | A lobby ID and monotonically increasing revision. Joined members can read and subscribe to updates. No positions or roles in the row. Suppress revisions caused solely by hidden first-round outcomes. |

| RPC | Contract |
| --- | --- |
| `create_lobby`, `join_lobby`, `set_ready` | Create or resume guest membership, check invite validity, and mark a player ready after validating a recent fix inside the starting zone. Ready checks can refresh until the leader starts. Lobby create/join retries should return the existing result for the same request ID. |
| `update_settings`, `start_match` | Leader-only. Validate all settings and readiness at start. Lock the lobby before freezing the roster and writing the assignments, deadlines, and zone schedule. |
| `submit_location` | Derive the player from the session. Accept round ID, fix ID, coordinates, reported accuracy, and capture time. Return a generic acknowledgement for valid round-one submissions regardless of hidden assignment or outcome. |
| `get_lobby_state` | Validate membership, advance any elapsed deadlines, and return the server time, current phase and deadline, applicable zone, roster, and permitted results. Include tagger identities only after the first deadline. |

All state-changing RPCs derive actor identity from `auth.uid()` and validate membership and phase. Enforce the sample rate and validate coordinate, accuracy, and timestamp ranges on the server. Lock the match row before adjudication and state transitions. Deduplicate location retries by player and fix ID, and reject old-round or out-of-order samples. Write outcomes once per player with a database uniqueness constraint. On an eligible fix, evaluate outside-zone evidence before proximity, and evaluate proximity when either participant moves. Use server time for deadlines. Advance elapsed phases on authenticated state fetches and commands, deriving each next phase from the previous deadline. Clients refresh at deadlines and after a visibility change. Delayed requests cannot extend a round or replay old fixes.

### Location accuracy and privacy

- Keep the game open in the foreground. Ask for location before readying up, start `watchPosition()` after consent, and send fresh changes at most every three seconds. Show an actionable warning when fixes go stale. Never treat stale fixes as evidence of a catch or a boundary exit.
- Use PostGIS `geography` distances in meters. To catch a hider, require two distinct observations from each player within the configured distance, with fixes no more than 5 seconds apart and 10 seconds old at evaluation. Start with a reported accuracy limit of the smaller of 15 m and half the catch distance. For boundary exits, require two consecutive fresh fixes whose reported accuracy margins are entirely outside the circle. Reset evidence on a reliable contrary fix or a round transition. Recheck these thresholds with real phones before treating them as stable.
- On reconnect, use the same guest identity and resume with a fresh fix. An uninterrupted gap of more than 30 seconds without a usable fix during active play makes an otherwise surviving hider's result unverified. Apply coverage bookkeeping to every participant identically before the reveal so the UI does not expose assignments.
- Keep roles, raw location, and hidden outcomes in private schema tables. Allow members to read only the revision row through RLS and send snapshots through a membership-checked RPC. Grant RPC execution explicitly, lock down `SECURITY DEFINER` search paths where needed, and exercise cross-lobby and pre-reveal access tests.
- Store only the latest positions and the short-lived evidence needed to make decisions. Clear them on match finish and use a scheduled cleanup for abandoned matches. Expire results, lobbies, and unused guest accounts after a proposed 24 hours, with cleanup respecting active matches. Keep coordinates, invite tokens, and role assignments out of application logs, analytics, and public issue reports. Other players and the leader see outcomes and their own map position.
- Browser coordinates can be inaccurate or spoofed. Start with consenting friends in an agreed outdoor area away from roads or restricted spaces. Verify foreground tracking and screen-lock recovery in the field. [Supabase RLS](https://supabase.com/docs/guides/database/postgres/row-level-security) · [Supabase Cron](https://supabase.com/docs/guides/cron)

## Development and deployment

The foundation pull request adds a pinned Node LTS version, lockfile, `.env.example`, Wrangler config, `supabase/` migrations, and CI. It should document and support `npm ci`, `npx supabase start` (requires Docker), `npm run dev`, `npm run lint`, `npm run typecheck`, `npm test`, and `npm run build`. Local tests use seeded users and simulated coordinates. Remote phone testing uses an HTTPS URL.

| Environment | Setup |
| --- | --- |
| Local | Vite plus local Supabase. Use synthetic fixtures and an optional development map key. Reset the database from migrations and seed data. |
| Staging | A stable HTTPS Cloudflare Worker at `workers.dev`, connected to a `staging` branch, with a separate Supabase project and separate map key. Use it for multi-phone sessions and migration rehearsals. |
| Production | A separate Worker connected to `main`, with a dedicated Supabase project. Enable the build connection after the initial database and first production release pass staging checks. Start with the provided HTTPS hostname. |

1. **Provision** · A maintainer creates both Supabase projects and applies the repository migrations, enables anonymous sign-in and CAPTCHA, and verifies cleanup. Keep production admin access limited to maintainers.
2. **Configure** · Set the environment-specific `VITE_SUPABASE_URL`, `VITE_SUPABASE_PUBLISHABLE_KEY`, `VITE_MAPTILER_KEY`, and `VITE_TURNSTILE_SITE_KEY` as public build variables. Restrict each map key and CAPTCHA configuration to its intended origins. Keep database connection strings, CAPTCHA secrets, and service-role credentials out of the frontend bundle and repo. Use a development or staging key for local phone testing. [MapTiler key restrictions](https://docs.maptiler.com/guides/developer/credentials/api-key/)
3. **Build** · Connect Cloudflare Workers Builds to GitHub and use `npm run build`. Serve `dist/` as static assets with SPA fallback so `/join` works when opened from a QR code. Treat unreviewed fork PRs as CI-only. Use the staging branch for shareable previews and staging data. [Workers Builds](https://developers.cloudflare.com/workers/ci-cd/builds/) · [SPA routing](https://developers.cloudflare.com/workers/static-assets/routing/single-page-application/)
4. **Release** · Rehearse database changes on staging, then apply backward-compatible production migrations before the corresponding production frontend deploy. Smoke-test invite links, location permissions, role reveal, and round rollover on iOS and Android. Record the migration and deployment versions. Roll back a frontend release to its previous known-good deployment. Fix database issues forward when possible, and schedule breaking migrations after active matches end.
5. **Operate** · Review request errors, database latency, Realtime reconnects, GPS-quality and rejected-fix counts, and cleanup failures. At 20 players and one fix per three seconds, an active lobby generates about 7 position submissions per second. Measure a full 20-player lobby before expanding concurrent access. Review provider quotas and pricing before the beta. [Supabase Realtime limits](https://supabase.com/docs/guides/realtime/limits)

## Contributor backlog

| Issue | Work and acceptance criteria | Depends on |
| --- | --- | --- |
| Foundation and staging | Scaffold the web app and Supabase locally. Add CI, example configuration, seed fixtures, and an HTTPS staging deploy. A fresh clone builds and CI runs without production credentials. | — |
| GPS and map field test | Build a temporary staging-only map and location quality display. Use iOS Safari and Android Chrome outdoors to measure sample intervals and accuracy, test GPS permission denial and screen-lock recovery, and record findings using aggregate measurements. | Foundation |
| Lobby and QR | Implement guest sessions, leader settings, roster, readiness, invite links, and same-browser reconnect. Two phones can join by QR and code. Join retry avoids duplicate memberships and a non-leader cannot start. | Foundation |
| Round engine and reveal | Implement server-side role assignment, phases, deadlines, revision notifications, and snapshots. Tests confirm no pre-reveal role or outcome leaks and one transition under concurrent requests. | Foundation, lobby RPC contract |
| Live map and adjudication | Integrate the map with active and next zones. Implement server-side catch and boundary evidence, GPS warnings, and reconnect behavior. Automated tests cover exact distance, poor accuracy, stale fixes, out-of-bounds taggers, and shrink transitions. | GPS field test, round engine contract |
| Results and privacy | Build the results screen and expiry job. Verify unverified outcomes, location deletion, result expiry, and cross-lobby access restrictions. | Round engine, adjudication |
| Playtest and production release | Run automated and real-device checks. Play one default match and one custom-duration match end to end. Validate at least one real catch, boundary disqualification, reconnect, and role reveal. Record defects and release only after the checks pass. | Previous issues |

Start with foundation. Once its interfaces are agreed, contributors can take the lobby, round engine, and map work in parallel. Open an issue per backlog row, claim one before starting, and use a branch and pull request linked to that issue. Keep PRs focused and include verification steps. Include screenshots for UI changes and a replayable fixture for rule changes. Require green CI and a reviewer before merging. Put schema changes in committed migrations and update this plan when the group changes a game rule or deployment decision.

## First release acceptance checks

- **Lobby** · QR and code open the correct lobby from two phones. A reload preserves identity. A late join, duplicate start, and unauthorized settings change are handled correctly.
- **Rules** · A default game and a custom game run to completion. Exactly `n` taggers are assigned, all participant-facing data hides roles and eliminations through round one, and the reveal is atomic. The zone shrinks in every later round. Eligible proximity and boundary violations yield exactly one outcome per hider.
- **Recovery** · Clock skew, retries, a dropped Realtime connection, and a leader disconnect do not change outcomes. Denied or stale location produces clear feedback. Missing GPS coverage cannot count as a verified win.
- **Privacy and capacity** · Direct database reads and subscriptions cannot expose another lobby or raw locations. Finished and abandoned matches follow the deletion policy. A 20-player synthetic session stays responsive and logs contain no coordinates or invite tokens.
- **Deployment** · Staging and production use different backends and keys. The HTTPS production QR route works on iOS Safari and Android Chrome. A maintainer knows how to roll back the frontend and identify the active database migration.
