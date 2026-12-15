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
| Location, wake lock and map | W03 | W07, W08 | Permission state, start and stop, fresh readings, wake-lock release, boundary preview and rendering pause |
| Private database helpers | W01 | W05, W06, W09, W10 | Actor checks, membership, lock order, throttling, retry receipts and test clock isolation |
| Lobby and preflight | W05 | W07, W09 | Create, join, manage, preview, ready and resume lookup. Use the same geometry validation at preview and start. |
| Match clock and snapshots | W06 | W08, W09, W10 | Phase transitions, public revision, sealed projection, reveal and terminal results |
| Live commands | W09 | W02, W08, W11 | Sync, resume and withdrawal through the shared API. Cover stale rounds, retry safety and coverage gaps. |
| Scheduled maintenance | W10 | W11, W14 | Shared transition logic, expiration, activity protection and operational checks |

## Change procedure

1. Open the producer’s packet issue and link affected consumers. Show a synthetic example, compatibility impact and the acceptance test that exercises it.
2. Coordinate revisions to shared files with the integration owner. Keep W00’s interfaces usable by consumers working against fixtures. A proposed payload in an issue is provisional.
3. Include the schema, fixture, version, affected tests and migration implications in the change. For a breaking change, describe how active clients can finish under the old version. Follow the [deployment sequence](plan.md#environments-and-delivery).
4. Link the merged commit in the consumer issues. Each affected owner verifies against the merged artifact and reports the result using the [blocker workflow](COMMUNICATION.md#resolve-a-blocker).
