import type { DatabaseSync } from 'node:sqlite';

export type QueueStatus = 'queued' | 'running' | 'done' | 'failed';

export interface QueueItem {
  id: number;
  adapter: string;
  ref: string;
  target: string;
  status: QueueStatus;
  runId: string | null;
  createdAt: string;
  startedAt: string | null;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS queue (
  id INTEGER PRIMARY KEY AUTOINCREMENT, adapter TEXT NOT NULL, ref TEXT NOT NULL, target TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued', run_id TEXT, created_at TEXT NOT NULL, started_at TEXT);
`;

const now = () => new Date().toISOString();

/** Work-item queue in the factory's SQLite file. One item is `running` at a time. */
export class Queue {
  constructor(private readonly db: DatabaseSync) {
    this.db.exec(SCHEMA);
  }

  enqueue(i: { adapter: string; ref: string; target: string }): QueueItem {
    const r = this.db.prepare('INSERT INTO queue (adapter, ref, target, created_at) VALUES (?,?,?,?)').run(i.adapter, i.ref, i.target, now());
    return this.get(Number(r.lastInsertRowid))!;
  }

  get(id: number): QueueItem | undefined {
    const r = this.db.prepare('SELECT * FROM queue WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return r && toItem(r);
  }

  /**
   * Claim the oldest queued item and mark it running. Returns undefined when nothing is queued
   * OR when another item is already running (one-at-a-time).
   */
  next(): QueueItem | undefined {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const busy = this.db.prepare("SELECT 1 AS x FROM queue WHERE status = 'running' LIMIT 1").get();
      const row = busy ? undefined : (this.db.prepare("SELECT id FROM queue WHERE status = 'queued' ORDER BY id LIMIT 1").get() as { id: number } | undefined);
      if (row) this.db.prepare("UPDATE queue SET status = 'running', started_at = ? WHERE id = ?").run(now(), row.id);
      this.db.exec('COMMIT');
      return row ? this.get(row.id) : undefined;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  complete(id: number, runId: string | null, status: 'done' | 'failed'): void {
    this.db.prepare('UPDATE queue SET status = ?, run_id = ? WHERE id = ?').run(status, runId, id);
  }

  list(): QueueItem[] {
    return (this.db.prepare('SELECT * FROM queue ORDER BY id DESC').all() as Record<string, unknown>[]).map(toItem);
  }
}

function toItem(r: Record<string, unknown>): QueueItem {
  return {
    id: r.id as number,
    adapter: r.adapter as string,
    ref: r.ref as string,
    target: r.target as string,
    status: r.status as QueueStatus,
    runId: (r.run_id as string | null) ?? null,
    createdAt: r.created_at as string,
    startedAt: (r.started_at as string | null) ?? null,
  };
}
