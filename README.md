# Software Factory

Prompt (or Jira/GitHub issue) in, reviewed PR out. See [SPEC.md](SPEC.md) for the architecture.

## Status: phase 1 skeleton

Real: domain schemas, adapters, SQLite run store, deterministic state machine, resumable runner, workspace manager,
Agent SDK planner (read-only, schema-validated), dry-run PR, CLI.
Stubbed: implementer, blind tester, integration runner, arbiter, deterministic gates, reviewer, UI stage, CI, merge.

## Usage

```
npm install
npm test                      # state machine + runner tests, no LLM calls
npm run build

# real planner run against a target repo; PR stays a dry run unless --create-pr
npx tsx src/cli.ts run "Add DELETE /notes/{id}" --target D:\FactorySandbox --stop-after pr_open
npx tsx src/cli.ts status [runId]
npx tsx src/cli.ts answer <runId> yes     # answer an open question or plan gate
npx tsx src/cli.ts resume <runId>
```

Auth for the planner is whatever the Claude Code CLI on this machine uses (login or `ANTHROPIC_API_KEY`).
State: `FACTORY_DB` (default `.factory.db`); per-run worktrees: `FACTORY_WORK` (default `.work`).

## Layout

- `src/machine.ts`: pure transition table, loop caps (default 2), escalation edges
- `src/runner.ts`: executes the handler for the persisted state, records each transition before the next stage runs
- `src/workspace.ts`: worktree A (real checkout) and workspace B (empty dir + contract slice only; the tester is blind by construction)
- `src/planner.ts`: the only real agent so far
- `src/stubs.ts`: canned agents for every other role
