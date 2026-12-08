import { z } from 'zod';
import { ROLES, slices, type AgentUsage, type Agents, type ReviewResult, type Workspace } from './agents.js';
import { runChecks } from './checks.js';
import type { Failure, Finding, Plan, ServiceDescriptor } from './domain.js';
import { runIntegration } from './integration.js';
import { createSdkPlanner } from './planner.js';
import { runSdkAgent, type ToolPolicy } from './sdkAgent.js';
import { loadServices } from './services.js';
import { ensureInstalled } from './checks.js';
import { verifyUi } from './uiVerify.js';
import { git } from './workspace.js';
import { dirname } from 'node:path';

export interface RealAgentOptions {
  /** Accepted per-stack rules from memory (grown from review findings). */
  rules?: (stack: string) => string[];
  models?: Partial<Record<keyof typeof ROLES, string>>;
  budgetUsd?: { planner?: number; implementer?: number; tester?: number; arbiter?: number; reviewer?: number };
  /** Called after each agent session so cost lands on the run (dashboard history and soft budget). */
  onUsage?: (runId: string, role: string, usage: AgentUsage, raw: string) => void;
}

const servicesFor = (ws: Workspace, plan: Plan): ServiceDescriptor[] => {
  const byName = new Map(loadServices(ws.target).map((s) => [s.name, s]));
  return [...new Set(plan.tasks.map((t) => t.service))].map((n) => byName.get(n)).filter((s): s is ServiceDescriptor => !!s);
};

/** Exact descriptor commands (plus extra args) are the only Bash the implementer gets. */
const bashFor = (services: ServiceDescriptor[]): string[] =>
  services.flatMap((s) => ['build', 'lint', 'format', 'unit'].map((k) => s.commands[k]).filter((c): c is string => !!c));

const rel = (obj: unknown) => JSON.stringify(obj, null, 2);

// ---------- implementer ----------
const IMPLEMENTER_SYSTEM = `You are the implementer in a software factory. You work in a git checkout (your current directory).
Implement exactly the tasks in the plan slice you are given, following the existing code style and structure of each service.

Hard rules:
- Write UNIT tests only, next to the code they test, in the service's existing unit-test project. Do NOT write integration, end-to-end
  or UI tests, and do not create folders named integration or e2e. A separate agent writes integration tests from the public contract.
- If the plan lists a contract file for a service as "modified" or "added", update that file so it matches the implementation exactly.
- Do not change dependency manifests (package.json, *.csproj, Cargo.toml, lockfiles), CI files, migrations, secrets or infrastructure.
- You run the unit tests yourself: use your shell tool (it is called Bash or PowerShell, whichever you have) to run the service's build, lint and\n  unit-test commands (you may only run the exact commands listed, one command per call, no chaining or redirection) and make them pass.\n  Fix failures and re-run until green. Only the integration tests are run by someone else; never claim unitTestsPassed without having run them.
- You may not use git. The orchestrator commits your work.
- When given failure reports or review findings, fix the root cause in the implementation. You will never see the tests that produced a
  failure report; do not try to find them. If a report seems to contradict the plan, say so in "notes" instead of bending the plan.
Return the required JSON when done.`;

const ImplementerOut = z.object({ summary: z.string(), unitTestsPassed: z.boolean(), notes: z.array(z.string()) });

// ---------- blind tester ----------
const TESTER_SYSTEM = `You are the integration tester in a software factory. You are BLIND to the implementation: your working
directory contains only contract.json (the public contract, acceptance criteria and dependency strategy) and helpers.mjs.
There is no source code, and you must not look for it. Test black-box over HTTP.

Rules:
- For each service in contract.json, write tests in tests/<service-name>/*.test.mjs using node:test and the helpers in helpers.mjs
  (call, expectStatus, expectThat). Tests read the base URL from the environment via helpers.mjs; never hardcode hosts or ports.
- Start every test title with the requirement id it verifies, e.g. "R1: DELETE of an existing note returns 204".
- Cover every acceptance criterion that is observable over HTTP, including each documented error status. Create the data your test needs
  through the API; tests must be independent and order-insensitive.
- Do not add dependencies. You cannot run the tests (the service is not available to you); check syntax with "node --check <file>".
- Criteria that are only about UI or about unit-level internals are out of scope for you: list them in "skipped".
Return the required JSON when done.`;

const TesterOut = z.object({
  files: z.array(z.string()),
  coverage: z.array(z.object({ requirement: z.string(), tests: z.array(z.string()) })),
  skipped: z.array(z.object({ criterion: z.string(), reason: z.string() })),
});

// ---------- arbiter ----------
const ARBITER_SYSTEM = `You arbitrate failed integration tests in a software factory. The plan (with its contract and acceptance criteria) is the
source of truth. For each failure decide who is wrong:
- "implementation": the behaviour contradicts the plan's contract or acceptance criteria.
- "test": the test asserts something the plan does not require or gets the contract wrong (you may read the tests in your working directory).
- "plan": the plan itself is contradictory, incomplete or impossible, so neither side can be right. Use this sparingly: only when two parts of the plan conflict or a requirement cannot be satisfied as written.
Judge strictly against the plan, not against what seems natural. Return one verdict per failure id.`;

const ArbiterOut = z.object({ verdicts: z.array(z.object({ id: z.string(), cause: z.enum(['implementation', 'test', 'plan']), reason: z.string() })) });

// ---------- reviewer ----------
const REVIEWER_SYSTEM = `You are a pull-request reviewer in a software factory. You see ONLY the plan, the original request and the diff (plus read access to
the checked-out repository). You know nothing about how the change was produced. Review for:
- security (authn/authz, input validation, injection, secrets, unsafe defaults),
- adherence to the plan and the original request (missing or extra behaviour),
- coding style consistent with the surrounding code, extensibility, clarity, and unit-test quality.
Severity: "blocker" = must not merge (security hole, plan violated, broken behaviour); "major" = significant defect or maintainability problem that should be fixed
before merge; "minor"/"nit" = optional. Be specific: cite file and line where you can. Do not invent problems; an approved PR with no findings is a fine result.
If you notice a recurring convention that should become a standing rule for a stack, add it to proposedRules (stack = "dotnet" | "rust" | "react" | "angular" | "*").`;

const ReviewOut = z.object({
  findings: z.array(z.object({ severity: z.enum(['blocker', 'major', 'minor', 'nit']), text: z.string(), file: z.string().nullable(), line: z.number().nullable() })),
  proposedRules: z.array(z.object({ stack: z.string(), rule: z.string() })),
});

export const MAX_DIFF_CHARS = 150_000;

export function createRealAgents(opts: RealAgentOptions = {}): Agents {
  const model = (r: keyof typeof ROLES) => opts.models?.[r];
  const planner = createSdkPlanner({ model: model('planner'), maxBudgetUsd: opts.budgetUsd?.planner });

  return {
    planner,

    async implementer({ plan, ws, failures, findings }) {
      const services = servicesFor(ws, plan);
      ensureInstalled(ws.a, services, dirname(ws.a)); // trusted orchestrator step; the agent may not run installs
      const rules =[...new Set(services.flatMap((s) => opts.rules?.(s.stack) ?? []))];
      const sections = [
        `# Plan slice\n${rel(slices.implementer(plan))}`,
        `# Services (descriptors: paths and the commands you may run)\n${rel(services.map((s) => ({ name: s.name, stack: s.stack, path: s.path, commands: { build: s.commands.build, lint: s.commands.lint, format: s.commands.format, unit: s.commands.unit }, contract: s.contract })))}`,
      ];
      if (rules.length) sections.push(`# Standing rules for these stacks\n${rules.map((r) => `- ${r}`).join('\n')}`);
      if (failures.length) sections.push(`# Failure reports to fix (request, expected, actual, plan reference)\n${rel(failures.map(({ cause: _c, ...f }) => f))}`);
      if (findings.length) sections.push(`# Review / UI findings to address\n${rel(findings)}`);
      const policy: ToolPolicy = { root: ws.a, canWrite: true, bashPrefixes: bashFor(services) };
      const r = await runSdkAgent({ role: ROLES.implementer, cwd: ws.a, system: IMPLEMENTER_SYSTEM, prompt: sections.join('\n\n'), schema: ImplementerOut, policy, model: model('implementer'), maxBudgetUsd: opts.budgetUsd?.implementer ?? 4 });
      // The orchestrator, not the agent, owns git.
      if (git(ws.a, 'status', '--porcelain')) {
        git(ws.a, 'add', '-A');
        git(ws.a, 'commit', '-m', `factory: ${r.output.summary.split('\n')[0]!.slice(0, 100)}`);
      }
      opts.onUsage?.(ws.runId, 'implementer', r.usage, r.raw);
    },

    async tester({ plan, ws, corrections }) {
      const sections = [`Read contract.json in your working directory, then write the tests.`];
      if (corrections.length) sections.push(`# Corrections: these tests were judged wrong against the plan. Fix them.\n${rel(corrections.map(({ cause: _c, ...f }) => f))}`);
      const policy: ToolPolicy = { root: ws.b, canWrite: true, bashPrefixes: ['node --check'] };
      const r = await runSdkAgent({ role: ROLES.tester, cwd: ws.b, system: TESTER_SYSTEM, prompt: sections.join('\n\n'), schema: TesterOut, policy, model: model('tester'), maxBudgetUsd: opts.budgetUsd?.tester ?? 3 });
      opts.onUsage?.(ws.runId, 'tester', r.usage, r.raw);
    },

    runIntegration: ({ plan, ws }) => runIntegration(ws, plan),

    async arbiter({ plan, ws, failures }): Promise<Failure[]> {
      const policy: ToolPolicy = { root: ws.b, canWrite: false, bashPrefixes: [] };
      const r = await runSdkAgent({
        role: ROLES.arbiter,
        cwd: ws.b,
        system: ARBITER_SYSTEM,
        prompt: `# Plan\n${rel(plan)}\n\n# Failures\n${rel(failures)}`,
        schema: ArbiterOut,
        policy,
        model: model('arbiter'),
        maxBudgetUsd: opts.budgetUsd?.arbiter ?? 1.5,
      });
      opts.onUsage?.(ws.runId, 'arbiter', r.usage, r.raw);
      const verdict = new Map(r.output.verdicts.map((v) => [v.id, v]));
      return failures.map((f) => {
        const v = verdict.get(f.id);
        // A failure the arbiter did not rule on is treated as an implementation problem (the safe default: it gets fixed or capped).
        return { ...f, cause: v?.cause ?? 'implementation', actual: v ? `${f.actual} [arbiter: ${v.reason}]` : f.actual };
      });
    },

    runChecks: ({ plan, ws }) => runChecks(ws, plan),

    async reviewer({ plan, prompt, diff, ws }): Promise<ReviewResult> {
      const policy: ToolPolicy = { root: ws.a, canWrite: false, bashPrefixes: [] };
      const clipped = diff.length > MAX_DIFF_CHARS ? `${diff.slice(0, MAX_DIFF_CHARS)}\n[diff truncated at ${MAX_DIFF_CHARS} characters; read the files directly]` : diff;
      const r = await runSdkAgent({
        role: ROLES.reviewer,
        cwd: ws.a,
        system: REVIEWER_SYSTEM,
        prompt: `# Original request\n${prompt}\n\n# Plan\n${rel(slices.reviewer(plan))}\n\n# Diff\n${clipped}`,
        schema: ReviewOut,
        policy,
        model: model('reviewer'),
        maxBudgetUsd: opts.budgetUsd?.reviewer ?? 3,
      });
      return { findings: r.output.findings as Finding[], proposedRules: r.output.proposedRules, usage: r.usage };
    },

    uiVerify: ({ plan, ws }) => verifyUi(ws, plan, { models: { uiTester: model('uiTester'), uxExpert: model('uxExpert') }, onUsage: opts.onUsage }),
  };
}
