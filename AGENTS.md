# HomieRun engineering instructions

Codex and Claude Code share these conventions. HomieRun is a browser game of outdoor tag for small groups. Read [the game rules](plan.md#game-rules), then the [work packet](plan.md#work-packets), contracts and acceptance tests relevant to the task.

## Before changing code

Follow the [cross-agent communication protocol](COMMUNICATION.md) for every packet. Check the issue, active branch’s handoff and recent PR activity at startup and on resume. Confirm who owns the next edit before taking over. Read [decisions](decisions.md) and [shared interfaces](contracts.md) relevant to the change.

1. Find the packet in [progress.md](progress.md). Check the linked issue, owner and base commit. Verify the prerequisite changes are present in your checkout. For a standalone fix, identify the affected packet and behavior.
2. Inspect the working tree and existing changes. Use the assigned branch and isolated checkout. Preserve other contributors’ work. Follow [the contribution workflow](CONTRIBUTING.md) for ownership and handoff.
3. Treat [plan.md](plan.md) as the source for intended behavior. Check the actual repository for installed tools, scripts and implemented features. W00 establishes the scaffold and shared contracts. Flag conflicts between the design and implementation in the PR.

## Implementation boundaries

- Keep edits within the packet’s paths. After W00, coordinate dependencies, lockfile changes, routing, generated bindings, shared fixtures and contract changes with the integration owner. Agree on the interface before editing another worker’s files.
- Use strict TypeScript, the shared request and response types, and the established npm lockfile. Keep the browser behind the location and transport interfaces. Pocket Mode runs in the foreground. Native background tracking belongs to a future milestone.
- Keep role selection, deadlines, catch and boundary decisions, coverage and results authoritative in Postgres. Derive the actor from the authenticated session. Validate lobby membership and permissions server-side. Use the common transaction and retry helpers for mutations.
- Preserve round-one secrecy for every player, including the leader. Inspect snapshots, errors, revisions, audio, vibration and tracking feedback for leaks. A hidden elimination must leave the same observable response as an equivalent active player receives.
- Use meters for distances, seconds for durations, UTC timestamps for deadlines and longitude first in spatial points. Reject stale or duplicate GPS evidence. Stop location collection on withdrawal, visible elimination and match end.
- Add migrations with unique timestamp prefixes under `supabase/migrations/`. Preserve applied migrations. Include grants, access policies and regression tests with schema changes. Keep test clocks, forced roles, synthetic GPS and staging diagnostics out of production.
- Use synthetic data. Keep credentials, invite codes, tokens, real player locations and identifying screenshots out of commits, logs and PR evidence. Only public configuration belongs in `VITE_*` variables.

## Verification and handoff

- At meaningful milestones, before pausing and when blocked, [save a checkpoint](COMMUNICATION.md#save-a-checkpoint) in your own `handoffs/Wxx.md`. This file is part of your packet’s scope. Record a concrete next action, the implementation SHA and observed results. Verify the remote branch before describing a checkpoint as shared.
- Use the packet issue to [coordinate blockers](COMMUNICATION.md#resolve-a-blocker) and interface changes. Check replies before resuming dependent work. If posting or pushing is unavailable, give the user the pending update and identify local-only work. Leave board edits to the integration owner.
- Map changes to [acceptance tests](plan.md#acceptance-tests). Run the relevant [local checks](plan.md#local-build-contract) available in the checkout. For a documentation-only change, check links, examples and `git diff --check`. Use `git diff --cached --check` for staged additions.
- Use isolated local databases for reset tests. Load tests require an allowlisted test origin. Follow the [release gates](plan.md#release-gates) for hosted changes.
- Review the final diff. Report the packet, changed paths, test commands and results, pending device or service checks, and any interface change the next worker needs. Record a blocker with its reproduction steps when a dependency is missing.
