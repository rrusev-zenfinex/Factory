# Software Factory

Prompt (or GitHub issue) in, reviewed and CI-checked PR out. Architecture: [SPEC.md](SPEC.md).

## Status: first working version

The whole pipeline runs with real agents:

| Stage | Implementation |
|---|---|
| Intake | `prompt` and `github` (issue) adapters; optional write-back |
| Planner | read-only Agent SDK session, schema-validated plan, asks clarifying questions, sees system memory |
| Human gate | risk rules (auth, breaking contract, cross-service, dependencies, infra/IAM/prod, migrations/secrets) |
| Implementer | edits worktree A under an enforced tool policy; unit tests only; orchestrator owns git |
| Blind tester | works in workspace B (contract slice only, no source); black-box `node:test` HTTP tests |
| Integration | starts services from worktree A, runs the tests, structured failure reports (never test source) |
| Arbiter | classifies failures as implementation / test / plan flaw against the plan |
| Gates | format, lint, build, unit, audit, undeclared-breaking OpenAPI diff, scope and hard-block file rules |
| PR | real push + PR via `gh` with `--create-pr`, otherwise a dry run |
| Reviewer | fresh context (plan + prompt + diff), posted as a GitHub review with inline comments |
| UI | blind Playwright author (workspace C), headless run, UX expert on before/after screenshots |
| CI + merge | waits for required checks, merges if branch protection allows, else `awaiting_human` |
| Memory | decisions from merged runs, service index re-built from git HEAD, stale-decision flagging, proposed rules from reviews |
| Dashboard | the whole factory is operable from it: new work items with per-run options, queue (cancel), run detail (plan, timeline, live log, agent messages, diff, screenshots; resume / cancel / re-queue with guidance / post-merge check), approval inbox, history and cost, memory editor + re-index, settings (target repos with validation, defaults, loop caps, human-gate rules, models, worker pause) and a system-health check |

## Usage

```
npm install
npm test                                   # 50 tests, no LLM calls
npm run build
npx playwright install chromium            # once, for the UI stage

npx tsx src/cli.ts run "Add DELETE /notes/{id}" --target D:\FactorySandbox            # dry-run PR
npx tsx src/cli.ts run "..." --target D:\FactorySandbox --create-pr                    # real PR + merge
npx tsx src/cli.ts run "..." --target D:\FactorySandbox --stubs --stop-after pr_open  # planner only
npx tsx src/cli.ts status [runId]
npx tsx src/cli.ts answer <runId> yes     # answer a question, plan gate or budget prompt; then `resume <runId>`
npx tsx src/cli.ts serve                  # dashboard + API on :4317 + one-at-a-time queue worker
npx tsx src/cli.ts queue add "..." --target D:\FactorySandbox
npx tsx src/cli.ts postmerge <runId>      # failed post-merge CI -> GitHub bug issue -> queued work item
```

The planning phase is a chat: after you describe the work (or point at an issue) the planner reads the repo and asks 1-3 questions per round with suggested answers, you answer in the run's **Planning chat**, and it repeats until the plan is clear. You then approve it, or ask for changes (it revises the previous plan). Plan review is on by default for every plan (turn it off in Settings or per run).

Start with `serve`, open the dashboard, register a target repository under Settings, then queue work from **New work item**. Only registered targets can be queued from the dashboard; the CLI is optional.

For the dashboard UI: `npm --prefix dashboard install && npm --prefix dashboard run build`.

Auth for agents is whatever the Claude Code CLI uses (login or `ANTHROPIC_API_KEY`). Env: `FACTORY_DB`, `FACTORY_WORK`,
`FACTORY_TOKEN` (required header on dashboard mutations), `SLACK_WEBHOOK_URL` (notifications; the console is always on).

## Target repo contract

Each service has `services/<name>/service.yaml` with `stack`, `path`, `commands` (`install`, `build`, `lint`, `format`, `unit`,
`run`, optional `audit`), `contract.path`, `ports`, `dependsOn`, `ui`. See the sandbox at https://github.com/rrusev-zenfinex/FactorySandbox.

## Known gaps

- No contract-based stubs for neighbouring services yet (a plan that asks for `stub` dependencies is flagged, not run).
- Integration tests run services as local processes, not in Docker/testcontainers; no fake OIDC provider yet.
- No coverage threshold gate; `audit` runs only if a descriptor defines it.
- Retrieval is keyword (FTS5). `Embedder` in `src/memory.ts` is the seam for vectors.
- UI test failures count as implementation failures (no UI arbiter).
- No Jira adapter. Slack is a webhook, not the Slack connector.
- Windows-first; Rust and Angular stacks are untested (the sandbox has .NET and React).
