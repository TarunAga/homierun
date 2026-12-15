# HomieRun progress

**15 December 2026** · W00 merged through [PR #2](https://github.com/TarunAga/homierun/pull/2) and [CI passed](https://github.com/TarunAga/homierun/actions/runs/49554161209). TheKnowingEye owns W01–W02. TarunAga took over W03–W04 before the first implementation checkpoint.

[Claim a task](CONTRIBUTING.md#claim-a-task) · [Work packets](plan.md#work-packets) · [Acceptance tests](plan.md#acceptance-tests) · [GitHub Issues](https://github.com/TarunAga/homierun/issues)

The packet ID links to its handoff in this branch. For unfinished work, follow the latest checkpoint in the issue to the active feature branch. See [how to resume](COMMUNICATION.md#start-or-resume).

## Build board

| ID | Deliverable | Depends on | Status | Owner | Issue / PR | Verification |
| --- | --- | --- | --- | --- | --- | --- |
| [W00](handoffs/W00.md) | Foundation and shared contracts | — | Done | TheKnowingEye | [#1](https://github.com/TarunAga/homierun/issues/1) · [PR #2](https://github.com/TarunAga/homierun/pull/2) | Clean clone, CI, example payloads and sealed fixtures |
| [W01](handoffs/W01.md) | Database schema and access controls | W00 | In progress | TheKnowingEye | [#3](https://github.com/TarunAga/homierun/issues/3) | T01, T05 |
| [W02](handoffs/W02.md) | Guest sessions and browser transport | W00 | In progress | TheKnowingEye | [#4](https://github.com/TarunAga/homierun/issues/4) | T02, T08 |
| [W03](handoffs/W03.md) | GPS, map and wake-lock lifecycle | W00 | In progress | TarunAga | [#5](https://github.com/TarunAga/homierun/issues/5) | T06, T08 |
| [W04](handoffs/W04.md) | Staging and release workflow | W00 | In progress | TarunAga | [#6](https://github.com/TarunAga/homierun/issues/6) | T11 |
| [W05](handoffs/W05.md) | Lobby, QR invites and zone previews | W01 | Waiting | — | — | T01–T03 |
| [W06](handoffs/W06.md) | Match clock, assignments and reveal | W01 | Waiting | — | — | T03–T05, T07 |
| [W07](handoffs/W07.md) | Lobby screens and settings | W02, W03 | Waiting | — | — | T02–T03 |
| [W08](handoffs/W08.md) | Live game screens and Pocket Mode | W02, W03 | Waiting | — | — | T04, T07–T08 |
| [W09](handoffs/W09.md) | Proximity, boundaries and scoring | W05, W06 | Waiting | — | — | T04–T09 |
| [W10](handoffs/W10.md) | Scheduled advancement and data expiry | W05, W06 | Waiting | — | — | T09–T10 |
| [W11](handoffs/W11.md) | Client and backend integration | W07, W08, W09, W10 | Waiting | — | — | T01–T10 |
| [W12](handoffs/W12.md) | Multiplayer and access tests | W11 | Waiting | — | — | T01–T11 |
| [W13](handoffs/W13.md) | Load tests and admission cap | W11 | Waiting | — | — | T12 |
| [W14](handoffs/W14.md) | Field trials and pilot release | Early W03, W04 · Final W12, W13 | Waiting | — | — | T11–T13 and all release gates |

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
