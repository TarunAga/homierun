# Mystery boxes · optional power-ups

[Board](../progress.md#build-board) · [Game rules](../plan.md#mystery-boxes) · [Wire format](../contracts.md#mystery-boxes) · [Handoff protocol](../COMMUNICATION.md#save-a-checkpoint)

This work is outside the packet list. It adds an optional rule that is off by default. The branch is `feat/power-ups`, from `feat/w12-tests` (4119b4f). The implementation is at e75b554.

## Status

Complete for local play and ready for review. The team still has to agree on the rule ([D06](../decisions.md)).

- **Server** · One migration, `20261227100000_boxes.sql`. It adds the table `game.boxes` and replaces `normalize_settings`, `clock_settings`, `reply` and `score_fix` with copies that differ only in the lines about boxes. A later change to one of these four has to keep those lines.
- **Lobby** · The leader places boxes with the same sketch and text box as the park outline (`PointSketch.tsx`). Everybody reads the rule before the game.
- **Match** · A card on the map view and in Pocket Mode, yellow dots on the map in round one, announcements and higher-pitched cues. `src/match/boxes.ts` holds all the texts.

## Checks

All local, with synthetic GPS, at e75b554:

| Check | Result |
| --- | --- |
| `npx supabase test db` on a fresh database | 1,505 passed, 83 of them for boxes |
| `races.py`, the four `local.py` scripts and `migrations.mjs` | Passed |
| Live API tests | 28 passed. New: round-one secrecy with a box from every seat, and every box the form accepts is accepted by the server |
| Live browser games with four workers, then the full server | 12 passed, the rollback game skipped. New: a full game with sonar, a shield and danger sense |
| Unit tests, lint, types, build | 306 passed, clean |
| Browser suites: app, lobby, match, preview, location | 23, 18, 34, 2 and 3 passed. The location suite needs a build with `VITE_APP_ENV=staging` |
| Breaking eight box rules on purpose, before the review fixes | Seven were noticed. The eighth removed a check that could never matter, so the check is gone |

Run pgTAP before the live suites or after a reset. `retention/expiry.test.sql` counts rows, and those that the live tests leave behind make it fail.

An independent review found nothing that blocks publishing. Its six findings and most of its smaller ones are fixed, each with a test where one was missing.

Repeat the main ones with the stack and `.env.local` from the [README](../README.md):

```sh
npx supabase db reset --local && npx supabase test db
npx vitest run --config tests/api/live/vitest.config.ts boxes secrecy
npx playwright test --config tests/e2e/live/playwright.config.ts --project=games boxes
```

## Known limits

- Real phones, real GPS near a box, beeps in a pocket and crowding at a box need the field protocol. iPhones cannot vibrate from a website.
- Sonar gives no answer in a round of 30 seconds.
- A client from before this change cannot open a lobby that has boxes. Release the database first, then the client. See the [rollback note](../ops/release.md).
- Which player held which box stays in the database until the lobby is deleted, at most a day after the game. It holds no position and no time of collecting.
- The load test of W13 has not run with boxes.

## Next

Review the rule and the branch. Merge the packet branches first, in wave order.
