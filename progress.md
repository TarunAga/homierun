# HomieRun progress

**Initial state · 15 December 2026** · The game concept and [build plan](plan.md) are published. Development starts with **W00**. The first four parallel tasks are W01–W04 once W00 merges.

[Claim a task](CONTRIBUTING.md#claim-a-task) · [Work packets](plan.md#work-packets) · [Acceptance tests](plan.md#acceptance-tests) · [GitHub Issues](https://github.com/TarunAga/homierun/issues)

## Build board

| ID | Deliverable | Depends on | Status | Owner | Issue / PR | Verification |
| --- | --- | --- | --- | --- | --- | --- |
| W00 | Foundation and shared contracts | — | Ready | — | — | Clean clone, CI, example payloads and sealed fixtures |
| W01 | Database schema and access controls | W00 | Waiting | — | — | T01, T05 |
| W02 | Guest sessions and browser transport | W00 | Waiting | — | — | T02, T08 |
| W03 | GPS, map and wake-lock lifecycle | W00 | Waiting | — | — | T06, T08 |
| W04 | Staging and release workflow | W00 | Waiting | — | — | T11 |
| W05 | Lobby, QR invites and zone previews | W01 | Waiting | — | — | T01–T03 |
| W06 | Match clock, assignments and reveal | W01 | Waiting | — | — | T03–T05, T07 |
| W07 | Lobby screens and settings | W02, W03 | Waiting | — | — | T02–T03 |
| W08 | Live game screens and Pocket Mode | W02, W03 | Waiting | — | — | T04, T07–T08 |
| W09 | Proximity, boundaries and scoring | W05, W06 | Waiting | — | — | T04–T09 |
| W10 | Scheduled advancement and data expiry | W05, W06 | Waiting | — | — | T09–T10 |
| W11 | Client and backend integration | W07, W08, W09, W10 | Waiting | — | — | T01–T10 |
| W12 | Multiplayer and access tests | W11 | Waiting | — | — | T01–T11 |
| W13 | Load tests and admission cap | W11 | Waiting | — | — | T12 |
| W14 | Field trials and pilot release | Early W03, W04 · Final W12, W13 | Waiting | — | — | T11–T13 and all release gates |

## Keeping the board current

The integration owner updates this table when a task is claimed, reviewed, blocked or merged. Use GitHub handles and link the issue and PR. The verification column lists required checks. Link observed results in the issue or PR with the tested SHA, commands, remaining risks and next handoff.

- **Waiting** — A prerequisite is pending. Change to **Ready** once the required changes land on `main`.
- **In progress** — An owner has claimed the task and recorded the base SHA. Change to **In review** when the PR is ready for a teammate.
- **Blocked** — Record the blocker, the person able to resolve it and a concrete next step in the issue.
- **Done** — The change has merged and the packet’s completion evidence is linked. A tested subset of a packet stays open until the remaining work is verified.

For W14, start calibration after W03 and W04. Record that milestone separately from the final pilot, which also depends on W12 and W13.

## Release evidence

Use the [release criteria](plan.md#release-gates) for sign-off. Add a link to each checked item with the date, owner, commit, environment and sanitized result.

- [ ] Contract and rules reviewed
- [ ] Gameplay, privacy and recovery checks passed
- [ ] Staging deploy and rollback rehearsed
- [ ] Capacity measured and pilot limit set
- [ ] iPhone and Android field trials passed
- [ ] Production smoke test and pilot launch confirmed
