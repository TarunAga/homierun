# Contributing to HomieRun

Start with the [game concept](README.md), find an available task on the [progress board](progress.md), then read its [work packet](plan.md#work-packets). Each packet has a stable ID, dependencies, owned paths and completion criteria. **W00** establishes the app scaffold and contracts used by the rest of the team.

## Claim a task

1. Search [GitHub Issues](https://github.com/TarunAga/homierun/issues) for the packet ID. Use one issue per packet. If it is missing, use the [work packet form](https://github.com/TarunAga/homierun/issues/new?template=work-packet.yml) with a title such as `[W03] Browser location and map`.
2. Comment with your GitHub handle, intended scope, dependencies and base commit. Assign yourself if you have access. If someone already owns it, coordinate a smaller piece with them before starting.
3. Check that the prerequisites have merged into `main`. The integration owner confirms the assignment and updates [progress.md](progress.md). The issue carries day-to-day updates so parallel branches can avoid editing the same tracker.

## Start a branch

Use one isolated checkout per active worker. With write access, clone the repository and create a branch from the latest `main`. Replace the example packet and description with your own.

```sh
git clone https://github.com/TarunAga/homierun.git
cd homierun
git fetch origin
git switch -c codex/w00-foundation origin/main
git rev-parse HEAD
```

For a fork, clone your fork, add the project as `upstream`, fetch it and branch from `upstream/main`. Push to your fork’s `origin` and target `TarunAga/homierun:main` in the PR. Use a short branch name such as `claude/w07-lobby` or `feat/w08-pocket-mode`. Record the starting SHA in the issue.

## Coordinate across sessions

Follow [the handoff protocol](COMMUNICATION.md) for claims, checkpoints, blockers and takeovers. Keep your packet’s handoff on its working branch and link the latest pushed version in the issue. Check the [interface index](contracts.md) before changing shared behavior and use the [decision log](decisions.md) for reviewed design changes.

## Build and verify

Before W00 merges, the repository contains design and coordination documents. W00 supplies the pinned tools, example environment, scripts and CI. After it lands, follow the [local build contract](plan.md#local-build-contract) and the setup instructions in the README. Use a Docker-compatible runtime, a separate local Supabase project and distinct ports for each concurrent checkout.

| Change | Evidence to include |
| --- | --- |
| Documentation | Check relative links, task IDs and examples. Run `git diff --check` and check staged files with `git diff --cached --check`. |
| Web client | Run lint, type checking, relevant unit tests and a production build. Include browser steps and synthetic screenshots for visible changes. |
| Database or API | Apply migrations to a clean local database. Run pgTAP and relevant API tests with distinct guest sessions. Cover access denial and retries. |
| Gameplay or GPS | Provide a replayable synthetic trace, expected and actual outcomes, and the relevant [test IDs](plan.md#acceptance-tests). Record any pending [field tests](plan.md#field-protocol). |
| Deployment | Dry-run against the designated test target. Include migration order, smoke checks and recovery steps. Maintainers handle release approval. |

Use the shared [engineering instructions](AGENTS.md) whether you work manually, with Codex or with [Claude Code](CLAUDE.md). Keep private keys in ignored local files or protected provider settings. Use placeholders in examples. If you find a leak, contact a maintainer privately and omit sensitive values from the public issue.

## Open a pull request

Keep each PR focused on one reviewable change. Stage the intended paths, inspect `git diff --cached`, commit and push your branch with `git push -u origin HEAD`. Open a draft PR against `main` and include the packet ID in its title.

- [ ] Link the tracking issue and name the behavior the change delivers. Use a closing keyword only when the PR finishes the whole packet.
- [ ] Link the latest handoff, summarize remaining work and confirm that affected contributors can locate any changed contract.
- [ ] List affected paths and any shared contract, dependency or migration changes. Coordinate shared edits with the integration owner.
- [ ] Include applicable test IDs, exact commands, outcomes and sanitized evidence. List checks that still require a device or hosted environment.
- [ ] Describe how another contributor can reproduce the result. Include a rollback step for deployment or schema changes.
- [ ] Request a teammate’s review when ready. Resolve feedback and run the checks affected by subsequent edits.

Merge after review and passing applicable CI. The integration owner records the merged PR, evidence and newly available packets on [the board](progress.md). Keep incomplete field trials visible until a tester reports results. Production promotion follows the [release gates](plan.md#release-gates).
