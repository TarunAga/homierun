# Shared interface index

Use the [API design](plan.md#api-contract) together with [v1 exports and versions](src/contracts/index.ts), [request schemas](src/contracts/inputs.ts), [public projections](src/contracts/responses.ts), [browser interfaces](src/contracts/ports.ts) and [schedule preview](src/contracts/schedule.ts). The server owns all gameplay decisions.

For UI development use [phase fixtures](tests/fixtures/snapshots.ts), the [fake clock](tests/fixtures/time.ts) and [fixture transport](tests/fixtures/transport.ts). The transport accepts sync and resume. The [reveal example](tests/api/reveal.test.ts) crosses the first deadline. Keep fixture imports outside the app bundle.

W00 makes these wire choices for review before downstream work begins.

- Encode a 16-byte invite as 32 lowercase hexadecimal characters. Join codes use eight uppercase characters from `ABCDEFGHJKLMNPQRSTUVWXYZ23456789`. Member actions use `targetSeatId` and preflight uses `fix`.
- Specify starting radii to millimetre precision. W05 validates park topology, membership and readiness on the server. W06 computes the authoritative clock from the frozen settings.
- During intermission `currentZone` is the new target. The preview response carries a separate `preview` with null snapshot and revision. Cancelled snapshots omit roles, and both terminal phases omit zone data.

| Interface | Producer | Consumers | Agreement to verify |
| --- | --- | --- | --- |
| Shared types and fixtures | W00 | W01–W13 | Version manifest, request and response shapes, phase snapshots, sealed payload rejection and synthetic time |
| Identity and transport | W02 | W07, W08, W11 | Session recovery, idempotent commands, revision ordering, deadline sync and typed errors |
| Location, wake lock and map | W03 | W07, W08 | Permission state, start and stop, fresh readings, wake-lock release, boundary preview and rendering pause. `GamePorts.wakeLock` is null when the browser has none. |
| Private database helpers | W01 | W05, W06, W09, W10 | Actor checks, membership, lock order, throttling, retry receipts and test clock isolation |
| Lobby and preflight | W05 | W07, W09 | Create, join, manage, preview, ready and resume lookup. Use the same geometry validation at preview and start. |
| Match clock and snapshots | W06 | W08, W09, W10 | Phase transitions, public revision, sealed projection, reveal and terminal results |
| Live commands | W09 | W02, W08, W11 | Sync, resume and withdrawal through the shared API. Cover stale rounds, retry safety and coverage gaps. |
| Scheduled maintenance | W10 | W11, W14 | Shared transition logic, expiration, activity protection and operational checks |

## App wiring

W11 creates the real providers once per page in [src/app/game.ts](src/app/game.ts) and passes the same `ports` and `watchLobby` to every screen. A second instance would add a second guest session, sync loop or GPS watch.

- [src/app/screens.tsx](src/app/screens.tsx) maps routes to screens. `/match/:id` and `/results/:id` share one element, so finishing a match does not remount it. Each screen moves to the route that fits the server's phase.
- `homierun:stopped:<lobbyId>` in `localStorage` records Stop sharing for one lobby. The lobby and match screens both use it through [consent.ts](src/location/consent.ts), and every open tab follows it. GPS never restarts by itself while it is set. Only a tap that shares again may clear it: **Enable location**, **I’m ready** or **Share location again**. A new GPS reading is not consent. When the browser blocks storage or has no room, the record stays in memory for that page through [deviceStore.ts](src/deviceStore.ts).
- `homierun:last-result` in `sessionStorage` holds the ID of the lobby whose result this tab showed last, and nothing else. Home uses it to offer **See your last results**. It disappears with the tab or when the server no longer has the result.
- [public/start.js](public/start.js) runs before the app and keeps an invite out of the address bar even when the app cannot load. It leaves the token in memory as `window.homierunInvite`, and `captureInvite()` takes it over and deletes it. Never store or log it.
- `TransportError` code `SESSION` means that this browser has no guest session. A renewal that fails for lack of signal is `NETWORK`, and the next request tries again. The transport renews a token once half its life is gone.
- [production-markers.json](ops/production-markers.json) lists text that must never reach a production build. Add an entry with every new diagnostic screen or fixture. The release build also checks its source files with [bundle-modules.mjs](ops/bundle-modules.mjs). It refuses test files and any source of positions other than [the browser provider](src/location/browser.ts).

## Mystery boxes

**Proposed for review.** An optional rule from the branch `feat/power-ups`. See the [rules](plan.md#mystery-boxes). A game without boxes sends and receives exactly what it did before.

- `settings.mysteryBoxes` is a list of 1–10 `{ lat, lng }`. The key is absent without boxes, in requests and in snapshots. The server refuses a box that is not 20 m inside the first zone.
- `boxes` is a new field of the reply envelope while such a game is being played. It is not part of the snapshot, because it changes without a new public revision. `boxes.own` describes the caller's own box. Before the reveal it is only `none` or `held`, and the client schema refuses anything more.
- `boxes.blockedBy` lists the hiders whose shields just stopped a catch by the caller, each for as long as that hider is safe and still in play. The key is absent when there is none.
- `boxes.own.pulse` is null until the first sonar answer of the round.
- `game.box_view(p_lobby_id, p_seat_id, p_now)` builds the field and `game.reply` attaches it. Sonar stores its answer there, so the caller needs the lobby lock like for every reply.
- An older client refuses settings with a field that it does not know. It can play every game without boxes. Release the database first, then the client.

## Snitching and taunts

**Proposed for review.** Two optional rules from the branch `feat/mind-games`. See the [rules](plan.md#snitching-and-taunts). A game without them sends and receives exactly what it did before.

- `settings.snitch` and `settings.taunt` are `true` or absent, in requests and in snapshots. The server refuses any other value, and either one in a game of one round.
- `play_move_v1` takes `{ requestId, lobbyId, move }`, where `move` is `snitch`, `accept` or `taunt`. A taunt adds `sound`: `laugh`, `chicken` or `slow`. It returns the usual envelope. `PHASE_CHANGED` means too late or not allowed, with the same answer for every player in round one. `NOT_READY` means that a taunt lacks a good reading, or that nobody is left to snitch on. It uses the common retry keys and rate limit.
- `moves` is a new field of the reply envelope, from the reveal to the end of such a game. The client schema refuses it earlier. It is not part of the snapshot, because it changes without a new public revision. A spectator gets an empty object. Keys without content are absent.

| Caller | Keys |
| --- | --- |
| Hider | `offer` (caught, choose by then), `safe` (cannot be caught until then), `snitchedOn` (a time and no name), `taunt` (`ready`, `shield`, `shieldAt`) |
| Tagger | `caught` (hiders who are deciding), `blocked` (hiders this tagger cannot catch until then, `by` a `snitch` or a `shield`), `clues` (whom, `direction`, `aboutM`; both null when the server had no good reading of both players) |

- `game.use_shield` and `game.box_safe` keep the names that `score_fix` calls. They now cover everything that holds a catch off, including an open offer.
- `game.advance` first records the offers that ran out, each at its own end time. So `outcomes.decided_at` can be a few seconds before the transaction that writes it.
- Release the database first, then the client. An older client cannot open a lobby with these rules.

## Change procedure

1. Open the producer’s packet issue and link affected consumers. Show a synthetic example, compatibility impact and the acceptance test that exercises it.
2. Coordinate revisions to shared files with the integration owner. Keep W00’s interfaces usable by consumers working against fixtures. A proposed payload in an issue is provisional.
3. Include the schema, fixture, version, affected tests and migration implications in the change. For a breaking change, describe how active clients can finish under the old version. Follow the [deployment sequence](plan.md#environments-and-delivery).
4. Link the merged commit in the consumer issues. Each affected owner verifies against the merged artifact and reports the result using the [blocker workflow](COMMUNICATION.md#resolve-a-blocker).

## Wave 1 database boundary

**Proposed for review** · W05 and W06 are built in parallel and call each other. These private `game` signatures let each branch proceed. All run as `homierun_engine` with an empty search path. None is executable by `authenticated`. Callers hold the lobby row lock and pass the post-lock time as `p_now`. Cross-packet calls live in PL/pgSQL bodies, which bind at run time, so each migration also applies alone. A test may stub a missing counterpart inside its rolled-back transaction.

| Owner | Signature | Agreement |
| --- | --- | --- |
| W05 | `game.failure(p_code text, p_retry_after_ms integer default null) → jsonb` | Structured error envelope. Omit `retryAfterMs` when null. |
| W05 | `game.normalize_settings(p_settings jsonb) → jsonb` | Canonical settings with every default filled, including one null or integer per break. Null when a field or schedule rule fails. |
| W05 | `game.zone_schedule(p_settings jsonb) → table(round_index integer, radius_m numeric, clipped_zone gis.geometry, min_break_seconds integer, break_seconds integer, starts_offset_s integer, ends_offset_s integer)` | The only radius, break and geometry calculation, used by preview and start. Offsets count from the start anchor and include dispersal. A null `clipped_zone` means a plain circle. No rows when geometry is invalid. |
| W05 | `game.ready_to_start(p_lobby_id uuid, p_now timestamptz) → boolean` | Roster size, tagger count, readiness under the current settings version and preflight receipts at most 10 s old. |
| W05 | `game.find_lobby(p_lobby_id uuid default null) → table(lobby_id uuid, seat_id uuid)` | Membership lookup for the caller's `resume`. No rows when unauthorized or expired. |
| W06 | `game.wire_time(p_at timestamptz) → text` | RFC 3339 UTC with exactly three fractional digits. |
| W06 | `game.snapshot(p_lobby_id uuid, p_seat_id uuid) → jsonb` | The only snapshot builder, for every phase including `waiting`. |
| W06 | `game.reply(p_lobby_id uuid, p_seat_id uuid, p_now timestamptz, p_tracking text default null, p_known_revision bigint default null) → jsonb` | Success envelope. `snapshot` is null only when the known revision is current. |
| W06 | `game.advance(p_lobby_id uuid, p_now timestamptz) → boolean` | Apply every elapsed boundary in order. True if anything changed. No effect on a waiting or terminal lobby. |
| W06 | `game.settle(p_lobby_id uuid, p_now timestamptz) → boolean` | Finish early after the reveal when no hider remains. W09 calls it after recording outcomes. |
| W06 | `game.cancel(p_lobby_id uuid, p_now timestamptz, p_reason text) → void` | Terminal cancellation and purge, from waiting or live play. |
| W06 | `game.close_coverage(p_match_id uuid, p_round_index integer, p_ended_at timestamptz) → void` | Finalize gap flags for a round, including rounds with no fixes. W09 maintains the counters it reads. |

W05 exposes `create_lobby_v1`, `join_lobby_v1`, `preview_zones_v1`, `manage_lobby_v1` and `set_ready_v1`. W06 exposes `start_match_v1`. W09 exposes `sync_v1`, `resume_v1` and `stop_tracking_v1`. The code that mutates public state increments `lobbies.revision` once per transaction before calling `reply`.
