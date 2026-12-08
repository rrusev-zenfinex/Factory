import { describe, expect, it } from 'vitest';
import { Queue } from './queue.js';
import { Store } from './store.js';

describe('queue', () => {
  it('claims the oldest queued item and only one item runs at a time', () => {
    const q = new Queue(new Store(':memory:').raw);
    const a = q.enqueue({ adapter: 'prompt', ref: 'first', target: 'T' });
    const b = q.enqueue({ adapter: 'prompt', ref: 'second', target: 'T' });
    expect(a.status).toBe('queued');

    const claimed = q.next()!;
    expect(claimed.id).toBe(a.id);
    expect(claimed.status).toBe('running');
    expect(claimed.startedAt).toBeTruthy();
    expect(q.next()).toBeUndefined(); // a is still running, b must wait

    q.complete(a.id, 'run1', 'done');
    expect(q.get(a.id)).toMatchObject({ status: 'done', runId: 'run1' });
    expect(q.next()!.id).toBe(b.id);
    q.complete(b.id, null, 'failed');
    expect(q.next()).toBeUndefined();
    expect(q.list().map((i) => i.status)).toEqual(['failed', 'done']); // newest first
  });

  it('claims survive a reopened handle (state lives in SQLite)', () => {
    const store = new Store(':memory:');
    new Queue(store.raw).enqueue({ adapter: 'prompt', ref: 'x', target: 'T' });
    const again = new Queue(store.raw);
    expect(again.next()?.ref).toBe('x');
  });
});
