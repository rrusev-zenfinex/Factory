import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { EnvironmentBlockedError } from './environment.js';
import { parseTap, runIntegration, startService, toFailure } from './integration.js';
import { TESTER_HELPERS } from './workspace.js';
import type { Plan, ServiceDescriptor } from './domain.js';

describe('TAP parsing against real node --test output', () => {
  it('extracts passed and failed tests with the helper-formatted JSON error', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tap-'));
    writeFileSync(join(dir, 'helpers.mjs'), TESTER_HELPERS);
    writeFileSync(
      join(dir, 'a.test.mjs'),
      `import test from 'node:test';
import { call, expectStatus } from './helpers.mjs';
test('R1: health is ok', async () => { expectStatus(await call('GET', '/health'), 200); });
test('R2: unknown note is 404', async () => { expectStatus(await call('GET', '/nope'), 404); });
`,
    );
    const srv = createServer((req, res) => {
      res.statusCode = req.url === '/health' ? 200 : 500;
      res.end('x');
    });
    return new Promise<void>((resolve, reject) => {
      srv.listen(0, '127.0.0.1', () => {
        const port = (srv.address() as { port: number }).port;
        const child = spawn(process.execPath, ['--test', '--test-reporter=tap', '*.test.mjs'], { cwd: dir, env: { ...process.env, BASE_URL: `http://127.0.0.1:${port}` } });
        let stdout = '';
        child.stdout.on('data', (d) => (stdout += d));
        child.on('close', () => {
          srv.close();
        try {
          const tap = parseTap(stdout);
          expect(tap.passed).toEqual(['R1: health is ok']);
          expect(tap.failed).toHaveLength(1);
          const f = toFailure(tap.failed[0]!, { service: 'svc' });
          expect(f).toMatchObject({ request: 'GET /nope', expected: 'status 404', planRef: 'R2' });
          expect(f.actual).toContain('500');
          resolve();
        } catch (e) {
          reject(e);
        }
        });
      });
    });
  });
});

describe('runIntegration', () => {
  const plan = {
    tasks: [{ id: 'T1', service: 's', stack: 'dotnet', description: '', requirements: [], dependsOn: [] }],
    dependencies: [],
  } as unknown as Plan;

  function repoWith(svc: string) {
    const target = mkdtempSync(join(tmpdir(), 'it-'));
    mkdirSync(join(target, 'services', 's'), { recursive: true });
    writeFileSync(join(target, 'services', 's', 'service.yaml'), svc);
    return target;
  }

  it('flags missing stub support when a runnable service is under test', async () => {
    const target = repoWith('name: s\nstack: dotnet\npath: services/s\ncommands:\n  run: node -e "0"\nports: [45998]\n');
    const r = await runIntegration({ target, a: target, b: tmpdir() } as never, { ...plan, dependencies: [{ service: 'x', mode: 'stub' }] } as Plan);
    expect(r.outcome).toBe('fail');
    expect(r.failures[0]!.cause).toBe('plan');
  });

  it('a UI-only plan (no runnable service under test) passes integration even with stub dependencies', async () => {
    const target = repoWith('name: s\nstack: react\npath: services/s\ncommands:\n  run: node -e "0"\nports: [45997]\nui: true\n');
    const r = await runIntegration({ target, a: target, b: tmpdir() } as never, { ...plan, dependencies: [{ service: 'api', mode: 'stub' }] } as Plan);
    expect(r.outcome).toBe('pass');
  });

  it('reports a service that fails to start as an implementation failure', async () => {
    const target = mkdtempSync(join(tmpdir(), 'it-'));
    mkdirSync(join(target, 'services', 's'), { recursive: true });
    writeFileSync(join(target, 'services', 's', 'service.yaml'), 'name: s\nstack: dotnet\npath: services/s\ncommands:\n  run: node -e "process.exit(1)"\nports: [45999]\n');
    const ws = { target, a: target, b: mkdtempSync(join(tmpdir(), 'b-')) } as never;
    const r = await runIntegration(ws, plan, { startupMs: 3000 });
    expect(r.outcome).toBe('fail');
    expect(r.failures[0]).toMatchObject({ id: 's: startup', cause: 'implementation' });
  });
});

export type _Unused = ServiceDescriptor;

describe('startService pre-flight', () => {
  it('refuses to start when the port is already taken by another process', async () => {
    const blocker = createServer((_, res) => res.end('stale'));
    await new Promise<void>((r) => blocker.listen(0, '127.0.0.1', () => r()));
    const port = (blocker.address() as { port: number }).port;
    const svc = { name: 'api', stack: 'dotnet', path: 'api', commands: { run: 'node -e "setTimeout(()=>{},5000)"' }, ports: [port], dependsOn: [], ui: false } as unknown as ServiceDescriptor;
    await expect(startService(svc, tmpdir(), 2000)).rejects.toThrow(EnvironmentBlockedError);
    await new Promise((r) => blocker.close(r));
  });
});