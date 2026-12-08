import { dirname, join } from 'node:path';
import { readdirSync } from 'node:fs';
import { z } from 'zod';
import { ROLES, type AgentUsage, type Workspace } from './agents.js';
import { changedFiles } from './checks.js';
import type { Finding, Plan } from './domain.js';
import { runSdkAgent } from './sdkAgent.js';
import { loadServices } from './services.js';
import { baseWorktree, captureScreens, runPlaywright, seedUiWorkspace, startUiStack, uiCodeChanged, uiStack } from './ui.js';

const UI_AUTHOR_SYSTEM = `You are the UI tester in a software factory. You are BLIND to the implementation: your working directory contains only ui-contract.json
(acceptance criteria and the public contract) and a Playwright config. There is no source code and you must not look for any.

Rules:
- Write Playwright specs in ui/*.spec.mjs using "@playwright/test". The app is served at the configured baseURL; use page.goto('/').
- Locate elements ONLY by what a user perceives: getByRole (with accessible name), getByLabel, getByPlaceholder, getByText. Never use CSS or test-id selectors.
- Start every test title with the requirement id it verifies, e.g. "R3: deleting a note removes it from the list".
- Create the data your test needs through the UI itself. Tests must be independent. Do not hardcode ports.
- If a criterion does not say enough to locate an element or predict visible behaviour, do NOT guess: list it in "skipped" with the reason.
- You cannot run the tests; check syntax with "node --check <file>".
Return the required JSON when done.`;

const UiAuthorOut = z.object({ files: z.array(z.string()), skipped: z.array(z.object({ criterion: z.string(), reason: z.string() })) });

const UX_SYSTEM = `You are a UX expert reviewing a UI change in a software factory. You get "before" and "after" screenshots of the application
(PNG files in your working directory, before/ and after/) and the UI-relevant part of the plan. Judge only what the change affected, against standard usability
heuristics: visibility of system status, match with user expectations, user control and error prevention, consistency, accessibility (contrast, target size, labels),
and layout/regression problems (overlap, clipping, misalignment, lost content). Open the images with the Read tool.
Severity: "blocker"/"major" = breaks or clearly degrades the experience and must be fixed; "minor"/"nit" = suggestion. Do not invent problems; no findings is a valid result.`;

const UxOut = z.object({ findings: z.array(z.object({ severity: z.enum(['blocker', 'major', 'minor', 'nit']), text: z.string() })) });

export interface UiVerifyOptions {
  models?: { uiTester?: string; uxExpert?: string };
  onUsage?: (runId: string, role: string, usage: AgentUsage, raw: string) => void;
  budgetUsd?: number;
}

export async function verifyUi(ws: Workspace, plan: Plan, opts: UiVerifyOptions = {}): Promise<{ ok: boolean; findings: Finding[] }> {
  const services = loadServices(ws.target);
  const stack = uiStack(services, plan);
  if (!stack.ui.length) return { ok: true, findings: [] }; // plan says UI affected but no UI service is part of it
  const base = dirname(ws.a);
  const c = seedUiWorkspace(ws, plan);

  // 1. Blind UI-test author (once per run; later cycles reuse the specs).
  if (!readdirSync(join(c, 'ui')).some((f) => f.endsWith('.spec.mjs'))) {
    const r = await runSdkAgent({
      role: ROLES.uiTester,
      cwd: c,
      system: UI_AUTHOR_SYSTEM,
      prompt: 'Read ui-contract.json in your working directory, then write the specs.',
      schema: UiAuthorOut,
      policy: { root: c, canWrite: true, bashPrefixes: ['node --check'] },
      model: opts.models?.uiTester,
      maxBudgetUsd: opts.budgetUsd ?? 3,
    });
    opts.onUsage?.(ws.runId, 'ui-tester', r.usage, r.raw);
  }

  const findings: Finding[] = [];
  const after = join(base, 'ux', 'after');
  const before = join(base, 'ux', 'before');

  // 2. Playwright against the implementer's checkout, plus "after" screenshots.
  const head = await startUiStack(ws.a, stack, base);
  try {
    const pw = await runPlaywright(c, head.url);
    findings.push(...pw.findings);
    await captureScreens(head.url, after, ['/']);
  } finally {
    head.stop();
  }

  // 3. UX review, only if UI source actually changed: "before" comes from an untouched checkout of the fork point.
  if (uiCodeChanged(changedFiles(ws), services)) {
    const baseDir = baseWorktree(ws);
    // Own install marker: the base checkout is a different worktree and needs its own node_modules.
    const old = await startUiStack(baseDir, stack, join(base, 'markers-base'));
    try {
      await captureScreens(old.url, before, ['/']);
    } finally {
      old.stop();
    }
    const ux = await runSdkAgent({
      role: ROLES.uxExpert,
      cwd: join(base, 'ux'),
      system: UX_SYSTEM,
      prompt: `# UI-relevant plan\n${JSON.stringify({ summary: plan.summary, requirements: plan.requirements, uiAffected: plan.uiAffected }, null, 2)}\n\nScreens: before/home.png and after/home.png`,
      schema: UxOut,
      policy: { root: join(base, 'ux'), canWrite: false, bashPrefixes: [] },
      model: opts.models?.uxExpert,
      maxBudgetUsd: 1.5,
    });
    opts.onUsage?.(ws.runId, 'ux-expert', ux.usage, ux.raw);
    findings.push(...ux.output.findings.map((f) => ({ ...f, text: `UX: ${f.text}` })));
  }

  const blocking = findings.filter((f) => f.severity === 'blocker' || f.severity === 'major');
  return { ok: blocking.length === 0, findings };
}
