# Snitching and taunts · optional rules

[Board](../progress.md#build-board) · [Game rules](../plan.md#snitching-and-taunts) · [Wire format](../contracts.md#snitching-and-taunts) · [Handoff protocol](../COMMUNICATION.md#save-a-checkpoint)

This work is outside the packet list. It adds two optional rules that are off by default. The branch is `feat/mind-games`, from [mystery boxes](power-ups.md) on `feat/power-ups` (d96b220). The implementation is at aed4c4e.

## Status

Complete for local play and ready for review. The team still has to agree on both rules ([D07](../decisions.md)).

- **Server** · One migration, `20261228100000_moves.sql`. It adds the tables `game.snitches`, `game.taunts` and `game.clues` and the command `play_move_v1`. It replaces `box_safe`, `use_shield`, `reply`, `clock_settings`, `clock_purge`, `advance`, `throttle` and `claim_request`, each with the lines for this change added. `normalize_settings` wraps its earlier version, now `normalize_board`. `score_fix` is unchanged.
- **Lobby** · Two checkboxes for the leader (`MindGames.tsx`). Everybody reads both rules before getting ready.
- **Match** · `src/match/moves.ts` holds the texts and `MoveCards.tsx` the cards. The offer stays on screen while the map view scrolls. In Pocket Mode both answers take a press of 0.7 seconds.

## Checks

All local, with synthetic GPS, at aed4c4e:

| Check | Result |
| --- | --- |
| `npx supabase test db` on a fresh database | 1,679 passed, 174 of them for these rules |
| `races.py`, the four `local.py` scripts and `migrations.mjs` | Passed |
| Live API tests | 29 passed. New: round-one secrecy with both rules on, including every move from every seat |
| Live browser games with four workers, then the full server | 13 passed, the rollback game skipped. New: five phones with a taunt, a snitch, a catch without an answer and a shield from a taunt |
| Unit tests, lint, types, build | 328 passed, clean |
| Browser suites: app, lobby, match, preview, location | 23, 19, 41, 2 and 3 passed. The location suite needs a build with `VITE_APP_ENV=staging` |
| Breaking 21 server rules on purpose, before the review fixes | 20 were noticed. The other removed the round-one check in `play_move`. Later checks and the missing rows refuse the same moves, so it is a second barrier |

An independent review found nothing that blocks publishing. Its nine findings are fixed.

Repeat the main ones with the stack and `.env.local` from the [README](../README.md):

```sh
npx supabase db reset --local && npx supabase test db
npx vitest run --config tests/api/live/vitest.config.ts secrecy access
npx playwright test --config tests/e2e/live/playwright.config.ts --project=games moves
```

## Known limits

- Whether 10 seconds are enough to notice a catch and take the phone out needs the field protocol. The server waits 13, because a phone may hear of the catch 3 seconds late. iPhones cannot vibrate from a website, so sound matters.
- “Too slow!” is a tune of plain tones and a text, not a voice.
- A clue says only the name when the server has no good reading of both players from the last 10 seconds.
- Who snitched on whom stays in the database until the lobby is deleted, at most a day after the game. Clues are deleted with the round.
- A client from before this change cannot open a lobby with these rules. Release the database first, then the client. See the [rollback note](../ops/release.md).
- The load test of W13 has not run with these rules.

## Next

Review the rules and the branch. Merge the packet branches and mystery boxes first.
