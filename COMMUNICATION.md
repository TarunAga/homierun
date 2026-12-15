# Working across Codex, Claude Code and GitHub

Use the packet ID everywhere. A teammate opening a fresh session should be able to find the owner, recover the latest pushed work and run the next check without access to the previous chat.

| Question | Where to look | Who updates it |
| --- | --- | --- |
| Who owns W03 right now? | Its [GitHub issue](https://github.com/TarunAga/homierun/issues), including recent comments and assignment | Packet owner and integration owner |
| What is ready or blocked? | [Progress board](progress.md#build-board) | Integration owner |
| Where did the last session stop? | The active branch’s `handoffs/W03.md`, branch history and draft PR | Current worker |
| What do both sides of an interface expect? | [Contract index](contracts.md), linked schema and fixtures | Contract owner |
| Why did we choose this behavior? | [Decision log](decisions.md) and [game rules](plan.md#game-rules) | Integration owner after review |

## Start or resume

1. Fetch the upstream repository and inspect local changes. Read the packet issue, linked blockers, PR comments and the packet’s handoff on the **active branch**. The links on the progress board show the version on the branch you are browsing. Follow the issue’s checkpoint link for unmerged work.
2. For new work, [claim the packet](CONTRIBUTING.md#claim-a-task). Search for an existing issue first. Record the owner, branch, base SHA and intended paths. If two people claim the same packet, the integration owner confirms one writer or splits the work into disjoint paths.
3. For a takeover, confirm the outgoing owner has stopped editing or that the integration owner has reassigned the work. Record the new owner in the issue. Fetch the named branch, including the contributor’s fork if applicable. Start from the latest verified remote tip in a clean checkout. Use a new branch from that tip if you cannot push to the original one.
4. Compare the recorded checkpoint with the actual branch. Read newer commits and the diff against the base. If the branch diverged, reconcile with the owner before changing shared files. Reproduce the last failing check or run the smallest relevant passing test before continuing.

Independent sessions check GitHub when they start, before touching a shared interface, when resuming after a blocker and before handing off. A GitHub notification can alert a person. An idle agent needs a new run to act on it.

## Save a checkpoint

Checkpoint after a working milestone, before switching tasks, when blocked and before a planned stop. Save early enough to survive an unexpected usage cutoff.

1. Review the diff and run the relevant checks. Commit the intended code on the feature branch. Record its SHA with `git rev-parse HEAD`. Label partial work and failed checks clearly.
2. Update only your packet’s `handoffs/Wxx.md`. Record the implementation SHA, completed work, remaining steps, test results, interface changes, blocker and next action. Commit that handoff separately so it can refer to an existing code commit.
3. Push the feature branch when authorized. Verify the remote tip using `git ls-remote origin refs/heads/<branch>`. Link the pushed handoff from the issue or draft PR using a GitHub permalink pinned to the handoff commit. The newest local commit is recoverable on another machine only after it is pushed.
4. If GitHub access or permission to post is unavailable, save the local handoff and give the contributor the branch, SHA, unsent update and any unpushed changes. Mark remote delivery as pending. A sudden cutoff can leave newer work on the original machine.

Use a short issue comment for a material change. Edit a stale checkpoint link or add a new comment when ownership, blockers or next steps change. Keep credentials, invite links, real coordinates and private chat transcripts out of public records.

```text
[W03] HANDOFF · <owner> · <branch> · <checkpoint permalink>
Completed: <behavior and code SHA>
Verified: <commands and outcomes, including failures>
Pending: <remaining work and affected packets>
Next: <one reproducible action>
```

## Resolve a blocker

Use the existing packet issue for a routine question. If a dependency needs its own owner or affects several packets, open a [blocker report](https://github.com/TarunAga/homierun/issues/new?template=blocker.yml). Link it from each affected issue and use GitHub’s **Blocked by** relationship where available. Keep the discussion in one thread.

| Event | Example update |
| --- | --- |
| Blocked | **[W07 → W05] BLOCKED** · The lobby preview needs the shape of the invalid-outline error. Please provide the response fixture and its expected field names. The remaining form fields can proceed. |
| Provider ready | **[W05 → W07] READY TO VERIFY** · The fixture and validator are in the linked PR. Run the invalid-outline case at the linked commit. |
| Consumer verified | **[W07 → W05] RESOLVED** · The lobby displays the expected error against the merged fixture. The linked test passes. |

Name the blocking owner and the smallest answer or change needed. Continue independent work. The consumer verifies the fix and records the result before clearing the blocker. A proposed interface in a comment stays provisional until the agreed contract lands.

## Finish

Use the [PR checklist](CONTRIBUTING.md#open-a-pull-request). Keep unfinished device checks or release work visible with an owner and a next step. The integration owner updates the board after merge, links the evidence and marks newly eligible packets ready. For W14, record early calibration separately from the final release.
