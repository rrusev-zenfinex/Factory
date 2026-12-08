import { describe, expect, it } from 'vitest';
import { diffOpenApi, scopeFailures } from './checks.js';

const base = {
  paths: {
    '/notes': { get: { responses: { '200': {} } }, post: { responses: { '201': {}, '400': {} }, requestBody: { content: { 'application/json': { schema: { required: ['title'] } } } } } },
    '/notes/{id}': { get: { responses: { '200': {}, '404': {} } } },
  },
};

describe('openapi breaking-change detection', () => {
  it('additive change is not breaking', () => {
    const after = structuredClone(base) as typeof base & { paths: Record<string, unknown> };
    (after.paths['/notes/{id}'] as Record<string, unknown>).delete = { responses: { '204': {} } };
    expect(diffOpenApi(base, after)).toEqual([]);
  });
  it('removed operation, removed response and newly required field are breaking', () => {
    const after = structuredClone(base) as typeof base;
    delete (after.paths['/notes/{id}'] as Record<string, unknown>).get;
    delete (after.paths['/notes'].post.responses as Record<string, unknown>)['400'];
    after.paths['/notes'].post.requestBody.content['application/json'].schema.required.push('body');
    const out = diffOpenApi(base, after);
    expect(out).toEqual(expect.arrayContaining(['removed operation GET /notes/{id}', 'removed response 400 of POST /notes', 'newly required request field "body" on POST /notes']));
  });
});

describe('scope and hard-block rules', () => {
  const plan = { risk: { level: 'low' as const, triggers: [] as never[] } };
  it('allows ordinary source and unit test changes', () => {
    expect(scopeFailures(['services/a/Program.cs', 'services/a.tests/NoteStoreTests.cs', 'services/a/openapi.yaml'], plan)).toEqual([]);
  });
  it('blocks integration tests, migrations/secrets/infra/CI, and undeclared dependency changes', () => {
    const f = scopeFailures(['services/a/tests/integration/x.cs', 'db/migrations/001.sql', '.github/workflows/ci.yml', 'services/web/package.json'], plan);
    expect(f.map((x) => x.id)).toEqual(['scope: integration tests', 'scope: hard block', 'scope: dependencies']);
  });
  it('allows dependency manifests when the plan declares the risk', () => {
    expect(scopeFailures(['services/web/package.json'], { risk: { level: 'medium', triggers: ['dependencies'] } })).toEqual([]);
  });
});
