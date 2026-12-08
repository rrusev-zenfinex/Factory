import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Plan, ServiceDescriptor } from './domain.js';
import { captureScreens, parsePlaywrightJson, runPlaywright, seedUiWorkspace, uiCodeChanged, uiStack } from './ui.js';

const svc = (name: string, over: Partial<ServiceDescriptor> = {}): ServiceDescriptor => ({ name, stack: 'x', path: `services/${name}`, commands: {}, ports: [], dependsOn: [], ui: false, ...over });
const plan = { tasks: [{ id: 'T', service: 'web', stack: 'react', description: '', requirements: [], dependsOn: [] }], requirements: [], contracts: [], uiAffected: true } as unknown as Plan;

describe('ui stack selection', () => {
  const all = [svc('api', { ports: [1] }), svc('web', { ui: true, dependsOn: ['api'], ports: [2] }), svc('other')];
  it('starts UI services and the services they depend on, dependencies first', () => {
    const s = uiStack(all, plan);
    expect(s.ui.map((x) => x.name)).toEqual(['web']);
    expect(s.start.map((x) => x.name)).toEqual(['api', 'web']);
  });
  it('detects UI code changes by service path prefix', () => {
    expect(uiCodeChanged(['services/web/src/App.tsx'], all)).toBe(true);
    expect(uiCodeChanged(['services/api/Program.cs'], all)).toBe(false);
  });
});

describe('Playwright plumbing (real chromium, local page)', () => {
  it('seeds workspace C, runs blind specs, reports failures, and captures screenshots', async () => {
    const srv = createServer((_req, res) => {
      res.setHeader('content-type', 'text/html');
      res.end('<main><h1>Notes</h1><button>Add</button></main>');
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
    try {
      const base = mkdtempSync(join(tmpdir(), 'ui-'));
      mkdirSync(join(base, 'a'));
      const ws = { a: join(base, 'a') } as never;
      const c = seedUiWorkspace(ws, plan);
      expect(existsSync(join(c, 'ui-contract.json'))).toBe(true);
      // C holds only the contract slice and config (plus the node_modules junction): no target code.
      writeFileSync(
        join(c, 'ui', 'x.spec.mjs'),
        `import { test, expect } from '@playwright/test';
test('R1: heading is shown', async ({ page }) => { await page.goto('/'); await expect(page.getByRole('heading', { name: 'Notes' })).toBeVisible(); });
test('R2: a Delete button exists', async ({ page }) => { await page.goto('/'); await expect(page.getByRole('button', { name: 'Delete' })).toBeVisible({ timeout: 1500 }); });
`,
      );
      const r = await runPlaywright(c, url, 120_000);
      expect(r.ok).toBe(false);
      expect(r.findings).toHaveLength(1);
      expect(r.findings[0]!.text).toContain('R2: a Delete button exists');

      const shots = await captureScreens(url, join(base, 'shots'), ['/']);
      expect(shots).toHaveLength(1);
      expect(existsSync(shots[0]!)).toBe(true);
    } finally {
      srv.close();
    }
  }, 180_000);

  it('parsePlaywrightJson tolerates empty output', () => {
    expect(parsePlaywrightJson('')).toEqual({ total: 0, failed: [] });
  });
});
