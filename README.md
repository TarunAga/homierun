# HomieRun

HomieRun is a browser-based game of tag played in a real-world area. Friends join the same lobby by scanning its QR code, then try to stay inside a shrinking map boundary and out of the taggers’ reach.

## How to play

1. The lobby leader sets the starting boundary on the map, chooses how many players will be taggers, and sets the catch distance and round timers.
2. Players scan the lobby QR code to join on their phones. When the game starts, it selects `n` taggers from the `m` players in the lobby. Tagger identities are revealed to the lobby after the first round ends.
3. A hiding player is marked as caught when they come within the configured distance of a tagger. A hiding player who crosses the map boundary is disqualified.
4. The boundary shrinks between rounds, leaving less room to hide. The default game has five rounds lasting 5, 4, 3, 2, and 1 minute respectively. The lobby leader can set custom round lengths.

## Lobby settings

| Setting | What it controls |
| --- | --- |
| Tagger count | How many players are selected as taggers from everyone in the lobby. |
| Round times | How long each round lasts. Defaults to 5, 4, 3, 2, and 1 minute. |
| Catch distance | The distance, in meters, within which a tagger catches a hiding player. |
| Starting boundary | The map area that players must stay within. It shrinks between rounds. |

## Project status

The app plays complete games against a local Supabase stack: create, join by link, QR or code, ready up, play, reveal, spectate and results. Scheduled cleanup, load limits, field trials and hosted environments are still in progress. Real phones have not been tested with the complete game yet. See the [progress board](progress.md).

## Run the game on one computer

Use Node 24.13.0 (see `.nvmrc`), npm 11.6.2 and a Docker-compatible runtime.

1. Install and start a local backend. The reset discards data in that local test project.

   ```sh
   npm ci
   npx supabase start
   npx supabase db reset --local
   ```

2. Copy `.env.example` to `.env.local`. Set `VITE_SUPABASE_PUBLISHABLE_KEY` to the publishable key from `npx supabase status`, and keep `VITE_SUPABASE_URL` on its API URL. Leave the other two values empty: the local stack has no human check, and without a map key the game shows zones and distances as text.
3. Run `npm run dev` and open the URL it prints. Use `localhost` or `127.0.0.1`, since browsers share location only with secure pages.
4. Each player needs a separate browser session: another browser, another browser profile or one private window. Tabs of the same profile are the same guest. A game needs three players.
5. In each window open the developer tools, choose **Sensors** and set a location near the lobby's centre. Change it every few seconds to walk. For a short game use a 100 m radius, a 15 m catch distance, a 15 s head start and rounds of 30 s.

Without `VITE_SUPABASE_URL` the app shows an offline preview of the default rounds, and every game link explains what is missing.

## Verify a checkout

```sh
npm run lint
npm run typecheck
npm test
npm run test:api
npm run build
npx playwright install chromium
npm run test:e2e
for config in tests/*-ui/playwright.config.ts; do npx playwright test --config "$config"; done
```

The API command currently replays synthetic messages around the reveal. `npm run test:e2e` builds its own copy without a backend and serves it on 127.0.0.1 port 4173. To use installed Edge set `PW_CHANNEL=msedge`. `npm test` also builds the app several times to check that diagnostics, fixtures and the preview stay out of real builds.

The live suite plays complete games with separate guests and controlled locations against the local backend. It needs the stack and `.env.local` from above, refuses hosted addresses, and takes about two minutes because rounds last at least 30 seconds.

```sh
npx playwright test --config tests/e2e/live/playwright.config.ts
```

Set `LIVE_SCREENSHOTS` to a folder to keep pictures of each screen.

## Load test

The load test plays many games at once with simulated phones that run the app's own sync code. It accepts only this checkout's local stack, or a staging project that you name in the shell ([how](handoffs/W13.md#run-against-staging-later)). It always refuses production. Staging stays closed until [production.json](tests/load/production.json) names the production project, which does not exist yet. One database accepts one load run at a time. The test raises the local match limit while it runs, then restores it and removes its guests.

```sh
npm run test:load -- smoke   # 12 phones, about 2 minutes
npm run test:load -- trial   # 100 phones, about 3 minutes, 2.5 GB of free memory
npm run test:load -- full    # T12: 1 and then 5 full lobbies, about 45 minutes on a quiet computer
```

Results go to `tests/load/results/`, as JSON and as a short summary. `smoke` and `trial` prove that the test works and never count as T12. The table marks which limits come from the [plan](plan.md#capacity-and-observability) and which are the runner's own.

| Exit code | Meaning |
| --- | --- |
| 0 | Every limit was met. For `full` this covers the load part of T12 only. Browser, map, signup and hosted costs need other checks |
| 1 | A limit was missed, or the run had a problem |
| 2 | The target was refused before any game started |
| 3 | Something was not measured, or a `full` run is no evidence because the computer was busy or the checkout had changes |

## Local database

Run npm and Docker in the same environment. For WSL use a separate Linux checkout and run `npm ci` there. Reserve the local project ID and ports in [config.toml](supabase/config.toml) for one checkout at a time. Use a private development network. The reset discards data in that local test project.

```sh
npx supabase start
npx supabase db reset --local
npx supabase test db
npx supabase stop
```

The local REST service exposes only the `api` schema, and guests reach the game through its versioned functions. Hosted setup is in the [operations runbook](ops/release.md).

See [the implementation plan](plan.md) for the tech stack, deployment setup, and contributor backlog.

## Contributing

Find a task on the [progress board](progress.md), follow the [contributor guide](CONTRIBUTING.md) and use the [handoff protocol](COMMUNICATION.md) to continue work across sessions.
