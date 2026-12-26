# HomieRun decision log

These entries summarize the current [build plan](plan.md). **Planned** describes the design to implement. **Deferred** records future scope. Field measurements and release checks belong with the corresponding issue or PR.

| ID | State | Decision and reason | Revisit when |
| --- | --- | --- | --- |
| D01 | Planned | [Pocket Mode](plan.md#pocket-mode) keeps the browser visible on an unlocked phone. The UI reports wake-lock loss and restores tracking after a fresh sync. | W03 and W08 measure tracking gaps and battery use in T13. |
| D02 | Deferred | [Native background tracking](plan.md#future-scope-for-native-background-tracking) needs platform support for locked phones. Keep the location provider replaceable. | Field trials show foreground play prevents practical use. |
| D03 | Planned | [Server-side scoring](plan.md#server-adjudication) keeps the clock, eligibility, zone checks and outcomes consistent across phones. Roles and eliminations stay sealed through round one. | A rule change affects fairness, secrecy or replay behavior. |
| D04 | Planned | A [three-second heartbeat](plan.md#decision-record) carries updates and revisions through one transport. | T12 shows unacceptable latency, capacity or battery cost. |
| D05 | Planned | [Shrinking circles and optional park outlines](plan.md#large-parks-and-custom-boundaries) support outdoor play areas up to a 3 km radius. Preview every transition before start. | Outdoor trials reveal unreachable zones or insufficient transition time. |
| D06 | Proposed | Optional [mystery boxes](plan.md#mystery-boxes) give round one a goal and hand out powers at the reveal. The leader picks each spot, because the game cannot see roads or water. Every power works by itself, since phones are in pockets. | Outdoor trials show crowding at boxes, unsafe routes, or a power that decides games. |
| D07 | Proposed | Optional [snitching and taunts](plan.md#snitching-and-taunts) start at the reveal. A clue names a direction and a rough distance, never coordinates. The victim learns that somebody snitched, not who. | Outdoor trials show that 10 seconds is too short in a pocket, that snitching decides games, or that players feel singled out. |

## Changing a decision

Propose the change in the affected packet issue. Include the problem, options, affected packets and a test that distinguishes the behaviors. After review, the integration owner adds a dated entry with the next ID, decision, rationale, consequences and PR link. Mark a replaced entry **Superseded by Dxx** and keep its history. Update the relevant plan, contracts and fixtures together.
