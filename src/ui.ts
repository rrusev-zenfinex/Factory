import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { copyFileSync, existsSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Workspace } from './agents.js';
import { slices } from './agents.js';
import { ensureInstalled, run } from './checks.js';
import type { Finding, Plan, ServiceDescriptor } from './domain.js';
import { startService, stopService, type RunningService } from './integration.js';
import { loadServices } from './services.js';
import { git } from './workspace.js';

const require = createRequire(import.meta.url);

/** Workspace C: blind UI-test author's directory. Empty except for the UI contract slice and Playwright config. */
export function seedUiWorkspace(ws: Workspace, plan: Plan): string {
  const c = join(dirname(ws.a), 'c');
  mkdirSync(join(c, 'ui'), { recursive: true });
  writeFileSync(join(c, 'ui-contract.json'), JSON.stringify(slices.uiTester(plan), null, 2));
  writeFileSync(
    join(c, 'playwright.config.mjs'),
    `import { defineConfig } from '@playwright/test';
export default defineConfig({
  testDir: './ui',
  timeout: 30000,
  workers: 1,
  retries: 0,
  reporter: [['json']],
  use: { baseURL: process.env.UI_URL, screenshot: 'only-on-failure', trace: 'off', headless: true },
});
`,
  );
  // Playwright must resolve from the factory's node_modules; a junction gives C that without copying any target code.
  const nm = join(c, 'node_modules');
  if (!existsSync(nm)) {
    const factoryNm = join(dirname(require.resolve('@playwright/test/package.json')), '..', '..');
    symlinkSync(factoryNm, nm, 'junction');
  }
  return c;
}

/** Services needed to exercise the UI: every UI service in the plan, plus the services they depend on (transitively). */
export function uiStack(all: ServiceDescriptor[], plan: Plan): { ui: ServiceDescriptor[]; start: ServiceDescriptor[] } {
  const byName = new Map(all.map((s) => [s.name, s]));
  const touched = new Set(plan.tasks.map((t) => t.service));
  const ui = [...touched].map((n) => byName.get(n)).filter((s): s is ServiceDescriptor => !!s?.ui);
  const need = new Map<string, ServiceDescriptor>();
  const visit = (s: ServiceDescriptor) => {
    if (need.has(s.name)) return;
    need.set(s.name, s);
    for (const d of s.dependsOn) {
      const dep = byName.get(d);
      if (dep) visit(dep);
    }
  };
  for (const s of ui) visit(s);
  // dependencies first
  return { ui, start: [...need.values()].sort((a, b) => Number(a.ui) - Number(b.ui)) };
}

export interface Playwrightrun {
  ok: boolean;
  findings: Finding[];
  raw: string;
}

interface PwSuite { specs?: { title: string; ok: boolean; tests: { results: { status: string; error?: { message?: string } }[] }[] }[]; suites?: PwSuite[] }

export function parsePlaywrightJson(out: string): { total: number; failed: { title: string; message: string }[] } {
  const start = out.indexOf('{');
  if (start < 0) return { total: 0, failed: [] };
  const report = JSON.parse(out.slice(start)) as { suites?: PwSuite[] };
  let total = 0;
  const failed: { title: string; message: string }[] = [];
  const walk = (s: PwSuite) => {
    for (const spec of s.specs ?? []) {
      total++;
      if (!spec.ok) {
        const err = spec.tests.flatMap((t) => t.results).find((r) => r.error)?.error?.message ?? 'failed';
        failed.push({ title: spec.title, message: err.replace(/\u001b\[[0-9;]*m/g, '').split('\n').slice(0, 6).join('\n') });
      }
    }
    for (const c of s.suites ?? []) walk(c);
  };
  for (const s of report.suites ?? []) walk(s);
  return { total, failed };
}

export function runPlaywright(c: string, uiUrl: string, timeoutMs = 5 * 60_000): Promise<Playwrightrun> {
  const cli = require.resolve('@playwright/test/cli');
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [cli, 'test', '--config', 'playwright.config.mjs'], { cwd: c, env: { ...process.env, UI_URL: uiUrl }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    const timer = setTimeout(() => p.kill('SIGKILL'), timeoutMs);
    p.on('close', () => {
      clearTimeout(timer);
      try {
        const r = parsePlaywrightJson(out);
        if (r.total === 0) return resolve({ ok: false, findings: [{ severity: 'major', text: `No UI tests were executed. ${err.slice(-600)}` }], raw: out });
        resolve({ ok: r.failed.length === 0, findings: r.failed.map((f) => ({ severity: 'major' as const, text: `UI test failed: "${f.title}": ${f.message}` })), raw: out });
      } catch (e) {
        resolve({ ok: false, findings: [{ severity: 'major', text: `Could not read Playwright results: ${(e as Error).message}. ${err.slice(-400)}` }], raw: out });
      }
    });
  });
}

/** Screenshot a set of routes with Playwright's chromium. Returns the files written. */
export async function captureScreens(uiUrl: string, outDir: string, routes: string[]): Promise<string[]> {
  const { chromium } = await import('@playwright/test');
  mkdirSync(outDir, { recursive: true });
  const browser = await chromium.launch();
  const files: string[] = [];
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    for (const r of routes) {
      await page.goto(new URL(r, uiUrl).toString(), { waitUntil: 'networkidle' });
      const f = join(outDir, `${r === '/' ? 'home' : r.replace(/[^a-z0-9]+/gi, '_')}.png`);
      await page.screenshot({ path: f, fullPage: true });
      files.push(f);
    }
  } finally {
    await browser.close();
  }
  return files;
}

/** Does the diff touch the source of a UI service? (spec: the UX expert runs only if UI code was modified) */
export function uiCodeChanged(changed: string[], services: ServiceDescriptor[]): boolean {
  return services.filter((s) => s.ui).some((s) => changed.some((f) => f.startsWith(s.path.replace(/\\/g, '/') + '/')));
}

/** Check out the fork point into its own worktree so "before" screenshots come from untouched base code. */
export function baseWorktree(ws: Workspace): string {
  const dir = join(dirname(ws.a), 'base');
  if (!existsSync(dir)) git(ws.target, 'worktree', 'add', '--detach', dir, ws.base);
  return dir;
}

export interface StackHandle {
  url: string;
  stop(): void;
}

/** Start the UI and everything it needs from `dir`. Returns the first UI service's URL. */
export async function startUiStack(dir: string, stack: { ui: ServiceDescriptor[]; start: ServiceDescriptor[] }, marker: string): Promise<StackHandle> {
  ensureInstalled(dir, stack.start, marker);
  const running: RunningService[] = [];
  try {
    for (const s of stack.start) running.push(await startService(s, dir, 120_000));
  } catch (e) {
    for (const r of running) stopService(r);
    throw e;
  }
  const ui = stack.ui[0]!;
  return { url: `http://localhost:${ui.ports[0]}`, stop: () => running.forEach(stopService) };
}

export { copyFileSync, readdirSync };
