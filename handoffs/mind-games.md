# Snitching and taunts · optional rules

[Board](../progress.md#build-board) · [Game rules](../plan.md#snitching-and-taunts) · [Wire format](../contracts.md#snitching-and-taunts) · [Handoff protocol](../COMMUNICATION.md#save-a-checkpoint)

This work is outside the packet list. It adds two optional rules that are off by default. The branch is `feat/mind-games`, from [mystery boxes](power-ups.md) on `feat/power-ups` (d96b220).

## Status

Built. The independent review is next.

- **Server** · One migration, `20261228100000_moves.sql`. It adds the tables `game.snitches`, `game.taunts` and `game.clues` and the command `play_move_v1`. It replaces `box_safe`, `use_shield`, `reply`, `clock_settings`, `clock_purge`, `advance`, `throttle` and `claim_request`, each with the lines for this change added. `normalize_settings` wraps its earlier version, now `normalize_board`. `score_fix` is unchanged.
- **Lobby** · Two checkboxes for the leader (`MindGames.tsx`). Everybody reads both rules before getting ready.
- **Match** · `src/match/moves.ts` holds the texts and `MoveCards.tsx` the cards. The offer stays on screen while the map view scrolls. In Pocket Mode both answers take a press of 0.7 seconds.

## Next

Fix what the review finds and record the final checks here.
