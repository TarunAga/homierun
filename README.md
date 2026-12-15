# HomieRun

HomieRun is a concept for a browser-based game of tag played in a real-world area. Friends join the same lobby by scanning its QR code, then try to stay inside a shrinking map boundary and out of the taggers’ reach.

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

The W00 foundation includes a local, interactive round preview and tested v1 contracts. Choose a round to see its radius, duration, walking break and next zone on an illustrated park. Live lobbies, GPS and scoring are planned.

## Run the preview

Use Node 24.13.0 (see `.nvmrc`) with npm 11.6.2. From the repository root run

```sh
npm ci
npm run dev
```

Open the URL Vite prints. The preview runs offline after installation and needs no keys. The join, lobby, match and results routes currently lead back to the preview. When adding real providers, copy `.env.example` to `.env.local` and set only public values.

## Verify a checkout

```sh
npm run lint
npm run typecheck
npm test
npm run test:api
npm run build
npx playwright install chromium
npm run test:e2e
```

The API command currently replays synthetic messages around the reveal. Live guest tests arrive in W12. Playwright serves the build on 127.0.0.1 port 4173. To use installed Edge set `PW_CHANNEL=msedge`. The load command refuses all targets until W13 provides the isolated runner.

## Local database

Run npm and Docker in the same environment. For WSL use a separate Linux checkout and run `npm ci` there. Reserve the local project ID and ports in [config.toml](supabase/config.toml) for one checkout at a time. Use a private development network. The reset discards data in that local test project.

```sh
npx supabase start
npx supabase db reset --local
npx supabase test db
npx supabase stop
```

W00 verifies the local Auth schema and guest role. The local REST service starts with the empty public schema. W01 must change the exposed schema to `api` when its migration creates it and verify grants before adding clients. There is no hosted configuration in this scaffold.

See [the implementation plan](plan.md) for the tech stack, deployment setup, and contributor backlog.

## Contributing

Find a task on the [progress board](progress.md), follow the [contributor guide](CONTRIBUTING.md) and use the [handoff protocol](COMMUNICATION.md) to continue work across sessions.
