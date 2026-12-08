# Software Factory: Architecture Specification

Status: Draft v0.1 for review
Date: 2026-12-08

## 1. Purpose

An automated pipeline that takes a work item (feature or bugfix) and carries it to a merged pull request, using isolated LLM agents with distinct roles, deterministic gates, and a persistent system memory. Humans intervene only at defined gates, on escalation, or when asked.

Target codebases: monorepos of micro-services in .NET, Rust, and Angular (TypeScript).

## 2. Goals and non-goals

### Goals
- Pluggable input: prompt first, Jira/GitHub issues later, through one adapter interface.
- Planning that is aware of existing system structure and past decisions.
- Implementation and integration testing by separate agents, with the tester blind to the implementation.
- Fresh-context review against the plan.
- UI verification and UX review when UI is affected.
- Deterministic, resumable, auditable control flow.
- Full visibility through a dashboard.

### Non-goals (v1)
- Auto-revert of merged changes.
- Parallel run execution (design for it, do not enable it).
- Hosted or remote runner (design to be portable, run locally first).
- Changes to prod, IAM, networking, or infrastructure resources.

## 3. Decisions summary

| Area | Decision |
|---|---|
| Runtime | Claude Agent SDK, TypeScript |
| Host | Windows 11, Docker Desktop, local CLI + local API |
| Factory repo | Separate repo (`D:\Factory`), targets configured and checked out into per-run worktrees |
| Control flow | Deterministic state machine in code; LLM agents work inside stages and cannot skip them |
| Durability | Every transition persisted in SQLite; runs resumable after crash or human wait |
| Plan format | Typed JSON schema (source of truth) with rendered Markdown view |
| Memory | SQLite + vector retrieval; re-indexed from git at run start; only the main agent writes, after merge |
| Dashboard | React; live status, history and cost, approval inbox, memory browser/editor |
| Notifications | Dashboard + CLI + Slack |
| Git identity | User's own account via `gh` login now; credentials abstracted for a later bot account |
| Loop caps | 2 rounds per loop, then escalate |
| Budget | Soft limits: notify and ask, never silently abort |
| Phasing | Thin vertical slice first, on a scaffolded sandbox monorepo |

## 4. System overview

```
 InputAdapter (prompt | jira | github)
        |
        v
   WorkItem ---> [Main Agent: Planner] <--> Memory (SQLite + vectors)
                        |
                    Plan (JSON, versioned)
                        |
                 [Human gate: risk rules]
                        |
        +---------------+----------------+
        v                                v
 [Implementer]                      [Blind Tester]  (also [Blind UI-test author] if UI)
 worktree A: code + unit tests      worktree B: plan contract only
        |                                |
        +---------> Main Agent <---------+
                 (arbitrates fix loop, max 2 rounds)
                        |
              Deterministic gates (build, lint, unit, coverage, scanners, contract diff)
                        |
                     Open PR
                        |
                 [Fresh Reviewer]  plan + prompt + diff, no chat history  (max 2 cycles)
                        |
              UI affected? -> [Playwright run] + [UX expert]  (max 2 cycles)
                        |
                  CI checks pass -> merge if rules allow
                        |
                  Memory update, run closed, queue next
```

## 5. Components

### 5.1 Input adapters
Interface (illustrative):
```ts
interface InputAdapter {
  name: string;
  fetch(ref: string): Promise<WorkItem>;
  report?(run: RunSummary, event: RunEvent): Promise<void>; // optional write-back
}
```
`WorkItem`: id, source, type (feature | bug | chore), title, description, links, raw payload, source reference.
- v1: `PromptAdapter` (no write-back).
- Later: `JiraAdapter`, `GitHubIssueAdapter` (write status, PR link, escalations back to the issue).
- Triggers: CLI command (`factory run "..."`) and dashboard form, feeding a single-worker queue.

### 5.2 Orchestrator (state machine)
- Owns stage order, loop caps, gates, isolation, credentials, budgets.
- Agents are invoked by the orchestrator with a role-specific prompt, tool allowlist, and input slice.
- Persists every transition and agent message to SQLite. A crash or restart resumes from the last checkpoint.
- Designed so each run uses its own branch and worktrees, which permits parallel runs later.

Run states: `intake -> planning -> awaiting_plan_gate? -> building -> integration -> gates -> pr_open -> review -> ui_verify -> ci_wait -> merged | awaiting_human | escalated | failed`.

### 5.3 Planner (main agent)
- Queries memory for the service map, contracts, conventions, and prior decisions.
- Asks clarifying questions (blocking) until every requirement has a testable acceptance criterion. Interactive in CLI and dashboard; for Jira/GitHub sources it also comments on the issue.
- Splits cross-service work into per-service tasks with explicit inter-service contracts.
- Authors or updates the OpenAPI / gRPC contract where none exists; the contract is committed with the PR.
- Declares `uiAffected`, risk classification, dependency strategy (stubbed vs real), and data/migration impact.
- After the build, arbitrates the implementer/tester loop against the plan.
- A plan found flawed mid-run escalates to the human immediately (no silent replan).

### 5.4 Implementer
- Works in worktree A with the code. Follows per-stack skills (.NET, Rust, Angular).
- Limited to unit tests. Cannot author or edit integration or UI tests.
- Receives only the plan slice for its tasks, plus failure reports (never test source) from the integration loop.

### 5.5 Blind integration tester
- Works in worktree B that never contains the implementation.
- Input: the plan's public contract (endpoints, schemas, auth rules, error cases, acceptance criteria).
- Neighbouring services are replaced by stubs generated from their contracts.
- Tests run in Docker/testcontainers with ephemeral DB and a local fake OIDC identity provider issuing test tokens for seeded users and roles.
- Test code is merged into the PR branch only at the integration step, by the orchestrator.

### 5.6 Integration fix loop
1. Both agents report ready to the main agent.
2. Orchestrator runs the integration suite against the built implementation.
3. On failure the main agent classifies each failure (implementation bug, test bug, plan flaw) against the plan.
4. Implementer receives failure reports only: request, expected, actual, plan reference. Tester receives corrections to its tests when the test is wrong.
5. Maximum 2 rounds, then escalate. A plan flaw escalates immediately. A "round" is one integration test run: the first failed run loops back to the implementer; a second failed run escalates.

### 5.7 Deterministic gates (run before any LLM review)
- Build, lint, format (analyzers, clippy, ESLint/Prettier).
- Unit tests with a coverage threshold on changed code.
- Security scanners (dependency audit and static analysis).
- Contract diff check (detects breaking OpenAPI/gRPC changes).
Failures return to the implementer and count against its loop.

### 5.8 Reviewer
- Fresh agent, input is the plan, the original prompt, and the PR diff. Has read access to the repo, but no history of implementer/tester conversations.
- Checks security, coding style, extensibility, clarity, and plan/prompt adherence.
- Severity levels: blocker, major, minor, nit. Blocker and major return to the implementer; minor and nit are recorded.
- Findings are posted by the orchestrator as a GitHub PR review with inline comments.
- Maximum 2 review cycles, then escalate.
- Findings feed the proposed-rules queue for per-stack skills (Section 9).

### 5.9 UI verification (only when `uiAffected` or UI paths changed)
- A path-based check confirms the planner's declaration.
- Blind UI-test author writes Playwright specs from the plan only. Specs are run headless against the built app and fake identity provider.
- UX expert agent compares before/after screenshots and applies usability heuristics to changed screens.
- Failures return to the implementer (maximum 2 cycles).

### 5.10 Merge
- Required CI checks must pass before merge (failures count against a loop).
- The factory merges if branch protection permits; otherwise it stops at `awaiting_human` with "approved, awaiting human."
- Never pushes to `main` directly.
- After merge, the main agent writes decisions to memory and the run closes.
- If post-merge CI fails, the factory creates a GitHub issue (run id, PR, failing check, logs) and auto-queues it as a new work item. High-risk rules still apply.

## 6. Human gates and risk rules

Gates are configurable rules evaluated against the plan (and again against the diff). Initial seed:
- Authorization/permission logic or token handling changes.
- Breaking public contract changes.
- Cross-service changes.
- New or upgraded third-party dependencies.

Hard blocks (always stop, never auto-proceed):
- Anything touching prod-named resources, IAM, networking, or infrastructure-as-code.
- DB migrations and secret/config files.
- Direct pushes to `main`.

More rules will be defined during development. Rule storage: versioned config, evaluated by the orchestrator, editable from the dashboard.

## 7. Plan schema (sketch)

```jsonc
{
  "planVersion": 1,
  "workItemId": "...",
  "summary": "...",
  "requirements": [{ "id": "R1", "text": "...", "acceptance": ["testable criterion"] }],
  "tasks": [{
    "id": "T1", "service": "astro-security", "stack": "dotnet",
    "description": "...", "requirements": ["R1"], "dependsOn": []
  }],
  "contracts": [{
    "service": "...", "kind": "openapi|grpc", "path": "...",
    "change": "added|modified|breaking", "endpoints": [ /* method, path, request, response, errors, auth */ ]
  }],
  "dependencies": [{ "service": "...", "mode": "stub|real" }],
  "uiAffected": false,
  "risk": { "level": "low|medium|high", "triggers": ["..."] },
  "assumptions": [],
  "decisions": [{ "title": "...", "rationale": "..." }]
}
```
Slices: implementer gets tasks, requirements, and contracts (it must implement them); tester gets contracts, acceptance criteria, and dependencies; reviewer gets the full plan; UI author gets UI-relevant requirements and contracts. A rendered Markdown view is generated for humans and the PR description. Plans are versioned; any replan is recorded.

## 8. Memory

Storage: SQLite (relational) plus vector index for semantic retrieval.

Contents:
- **Service map:** services, stack, owner paths, descriptor, endpoints, dependencies.
- **Contracts:** current OpenAPI/gRPC specs and history.
- **Decisions:** title, rationale, plan/PR reference, affected files, status (active, superseded, stale).
- **Conventions/rules:** per-stack skills and accepted rules.
- **Past plans and reviews:** embedded for retrieval.
- **Runs:** stages, verdicts, loop counts, tokens, cost (also feeds the dashboard).

Rules:
- Code-derived index is re-created from git `HEAD` at each run start; decisions whose referenced files changed are flagged `stale`.
- Only the main agent writes memory, and only from merged outcomes.
- Human can browse, search, edit, and export memory in a readable format from the dashboard.
- Manual entries by the human are allowed through the dashboard.

### Service descriptor (per service, committed in the target repo)
```yaml
name: astro-security
stack: dotnet            # dotnet | rust | angular
path: services/astro-security
commands: { build: "...", lint: "...", format: "...", unit: "...", integration: "...", run: "..." }
contract: { kind: openapi, path: api/openapi.yaml }
ports: [5001]
dependsOn: []
ui: false
```

## 9. Skills and rules

- Per-stack skills (.NET, Rust, Angular) selected automatically from the service descriptor.
- Start minimal. Reviewer findings that recur are proposed as new rules; the human accepts them from the dashboard.

## 10. Isolation and security

- Least-privilege tool allowlist per role (see matrix). No agent holds git or GitHub credentials; the orchestrator performs all git and GitHub actions.
- No secrets in agent context.
- Blind tester isolation is enforced by construction (separate worktree without implementation, no read path to worktree A).
- Implementer never sees integration test source.
- Reviewer is read-only.

| Role | Reads | Writes | Runs |
|---|---|---|---|
| Planner | Repo (read), memory | Plan, memory proposals | Index queries |
| Implementer | Worktree A, plan slice, failure reports | Worktree A (code, unit tests) | Build, lint, unit |
| Blind tester | Worktree B, contract slice | Worktree B (integration tests) | Integration in containers |
| Reviewer | Plan, prompt, diff, repo (read) | Findings | Read-only tools |
| UI author | Worktree C, UI plan slice | Playwright specs | Playwright |
| UX expert | Screenshots, plan UI slice | Findings | None |

## 11. Observability and dashboard

All run data lives in SQLite. React dashboard served by the factory's local API.

v1 views:
- **Live run status:** current stage, agent activity, loop counters.
- **History and cost:** past runs, verdicts, tokens and cost per run and per stage.
- **Approval inbox:** human gates, escalations, planner clarifying questions.
- **Memory browser/editor.**

Notifications on escalation, gate, soft-budget breach, and merge: dashboard, CLI, Slack.

Budget: soft limits on cost and wall-clock per run, configured per repo; crossing a limit raises an escalation to continue or stop.

## 12. Failure handling

| Situation | Behaviour |
|---|---|
| Vague input | Planner asks questions until criteria are testable |
| Loop cap reached (2) | Escalate to human with a summary |
| Plan flaw found mid-run | Escalate immediately |
| CI failure before merge | Return to implementer, counts toward cap |
| Branch protection requires human approval | Stop at `awaiting_human` |
| Crash or restart | Resume from last persisted checkpoint |
| Post-merge failure | GitHub issue created and auto-queued as work item |
| Budget soft limit | Notify and ask whether to continue |

## 13. Models

Configurable per role. Default: strongest model for planner and reviewer, mid-tier for implementer, tester, and UI author. Reviewer model may be set different from the implementer's to reduce shared blind spots.

## 14. Evaluation of the factory

A benchmark set of sample work items on the sandbox repo with known expected outcomes, including seeded traps: vague prompt, breaking contract change, plan flaw, auth-logic change (gate), cross-service change, UI regression. Run after changes to prompts, skills, or the state machine. Orchestrator logic also has ordinary unit tests.

## 15. Phased roadmap

0. **Sandbox:** scaffold a small monorepo (one .NET API with DB, one Angular app, optionally Rust later) with descriptors, CI, and fake OIDC.
1. **Thin vertical slice:** prompt adapter, planner (with clarifying questions), implementer, blind integration tester, fix loop, PR creation. SQLite run state and CLI.
2. **Gates and review:** deterministic gates, fresh reviewer, PR review comments, CI wait, merge, post-merge issue.
3. **Memory depth:** decisions, vector retrieval, re-index and staleness, human-editable export.
4. **UI stage:** blind UI-test author, Playwright, UX expert.
5. **Dashboard:** live status, history and cost, approval inbox, memory editor; Slack notifications.
6. **Adapters and hardening:** Jira/GitHub adapters with write-back, risk-rule editor, benchmark suite, bot account, parallel runs.

## 16. Open items

- Exact risk-rule syntax and which rules start as hard blockers.
- Coverage thresholds and lint/scanner rule sets per stack.
- Default models per role.
- Slack channel and message format.
- Rust test and run specifics (first sandbox example).
- Vector store choice (SQLite extension vs separate embedded store).

## 17. Implementation status (first version)

All roadmap phases have a first implementation, listed in README.md under "Status". Deviations from this spec so far:

- Implementer slice includes contracts (it must implement them).
- A loop "round" is one test run; the second failed run escalates (cap 2).
- Memory retrieval is FTS5 keyword search; vector retrieval is a seam (`Embedder`), not implemented.
- Integration tests run services as local processes; Docker/testcontainers, a fake OIDC provider and contract-based dependency stubs are not built yet.
- Reviewer findings are posted as a COMMENT review, not APPROVE/REQUEST_CHANGES, because the factory acts as the user's own GitHub account.
- Soft budget pauses the run at each multiple of the limit and asks a human to continue (kind `budget` in the approval inbox).
- UI test failures return to the implementer; there is no separate UI arbiter yet.
