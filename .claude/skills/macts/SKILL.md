---
name: macts
description: Contributor guide for changing the macts repo, for people and their coding agents. Use when picking up an issue, adding or changing an app manifest, touching generated packages, running checks, or preparing a PR.
---

# Working on macts

macts turns a macOS app's scripting dictionary into a manifest, and generates an
SDK, CLI plugin, MCP tools and HTTP API from that manifest. This skill is a
short map. The repo documents are the source of truth: read them rather than
relying on a summary.

## Rules that are easy to get wrong

1. **The manifest is the source of truth.** Never hand-edit a generated package
   (`packages/<app>`, `packages/<app>-server`). Change `manifests/<app>/app.yaml`
   or the generator, then regenerate. `pnpm generate:check` shows drift.
2. **AppleScript and JXA stay invisible.** No SDK, CLI, MCP, API, doc or error
   message may expose that terminology or mental model.
3. **Use pnpm, never npx or npm.** Run binaries with `pnpm exec <bin>`.
4. **Iterate with the cached fast path.** `pnpm verify:affected` while
   developing, then the full gate before review. Do not use `pnpm --filter`.
5. **Every publishable change needs a changeset** (`pnpm changeset`). `@macts/*`
   versions together.
6. **Public text stays outcome-focused.** No epic numbers, phase labels or agent
   attribution in commits, PRs, comments or docs.
7. **Real-app tests cannot run in CI.** They are gated by locally-run
   validation seals (attest-it) that CI enforces.

## Where to look

| Reference                                                                                   | Load when                                                                                              |
| ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| [CONTRIBUTING.md](../../../CONTRIBUTING.md)                                                 | Setting up, learning the package layout, or adding a new app step by step                              |
| [ENG_TEAM_INSTRUCTIONS.md](../../../ENG_TEAM_INSTRUCTIONS.md)                               | Choosing an issue, checking architecture invariants, test layers, git and PR rules, definition of done |
| [VISION.md](../../../VISION.md) and [STRATEGY.md](../../../STRATEGY.md)                     | A design choice depends on why macts exists or what ships in which order                               |
| [RELEASING.md](../../../RELEASING.md)                                                       | Cutting or reasoning about a release                                                                   |
| [skills/macts-compose-and-reuse/SKILL.md](../../../skills/macts-compose-and-reuse/SKILL.md) | Using macts to automate an app, as opposed to changing macts itself                                    |

## Picking up work

Issues labeled `greenlit` are ready to pick up. If you want to work on
something else, such as a new app, comment on the issue (or open one) first so a
maintainer can confirm scope before you build. Skip epics and issues labeled
`needs-decision`, `backlog`, `in progress`, `in review` or `blocked`. If an issue
is ambiguous, ask in its thread. File adjacent discoveries as new issues instead
of widening your diff.

## Before opening a PR

Run `pnpm build && pnpm lint && pnpm typecheck && pnpm test` from a clean state,
confirm API reports and the changeset are updated, and link the issue. Open the
PR and leave merging to the maintainers.

## Adding to this skill

Keep it public-safe and useful to any contributor. Do not add hostnames,
personal setup, internal planning or security-weakness lists. When a topic needs
more than a few lines, add a file under `references/` and a row to the table
above with a clear load condition.
