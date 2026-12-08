import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Memory } from './memory.js';
import { Store } from './store.js';

const sh = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, encoding: 'utf8' });

function repo() {
  const dir = mkdtempSync(join(tmpdir(), 'mem-'));
  mkdirSync(join(dir, 'services', 'a'), { recursive: true });
  writeFileSync(join(dir, 'services', 'a', 'service.yaml'), 'name: a\nstack: dotnet\npath: services/a\n');
  writeFileSync(join(dir, 'services', 'a', 'x.cs'), '1');
  sh(dir, 'init', '-b', 'main');
  sh(dir, 'add', '-A');
  sh(dir, 'commit', '-m', 'i');
  return dir;
}

describe('memory', () => {
  it('indexes services, stores decisions, retrieves them by keyword', () => {
    const target = repo();
    const m = new Memory(new Store(':memory:').raw);
    expect(m.reindex(target).services.map((s) => s.name)).toEqual(['a']);
    m.addDecision({ title: 'Hard delete for notes', rationale: 'No undo requirement; keeps store simple', files: ['services/a/x.cs'] });
    const ctx = m.planningContext({ id: 'w', source: 'prompt', type: 'feature', title: 'Delete notes', description: 'delete a note permanently', links: [], sourceRef: null });
    expect(ctx).toContain('Hard delete for notes');
  });

  it('flags decisions stale when their files change in a commit made outside the factory', () => {
    const target = repo();
    const m = new Memory(new Store(':memory:').raw);
    m.reindex(target);
    const d = m.addDecision({ title: 'Uses x', rationale: 'because', files: ['services/a/x.cs'] });
    writeFileSync(join(target, 'services', 'a', 'x.cs'), '2');
    sh(target, 'commit', '-am', 'human edit');
    expect(m.reindex(target).staled).toBe(1);
    expect(m.getDecision(d.id)!.status).toBe('stale');
  });

  it('proposed conventions are not applied until accepted', () => {
    const m = new Memory(new Store(':memory:').raw);
    const c = m.proposeConvention('dotnet', 'Use records for DTOs', 'review:abc');
    expect(m.acceptedRules('dotnet')).toEqual([]);
    m.setConventionStatus(c.id, 'accepted');
    expect(m.acceptedRules('dotnet')).toEqual(['Use records for DTOs']);
  });
});
