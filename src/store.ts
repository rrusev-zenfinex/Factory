import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import type { Plan, WorkItem } from './domain.js';
import { newCtx, type Event, type RunCtx, type RunState } from './machine.js';

export type RunStatus = 'running' | 'paused' | 'stopped' | 'done';

export interface RunRow {
  id: string;
  workItem: WorkItem;
  target: string;
  state: RunState;
  status: RunStatus;
  ctx: RunCtx;
  costUsd: number;
  createdAt: string;
  updatedAt: string;
}

export interface QuestionRow {
  id: number;
  runId: string;
  kind: 'clarify' | 'gate' | 'budget';
  question: string;
  answer: string | null;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY, work_item TEXT NOT NULL, target TEXT NOT NULL,
  state TEXT NOT NULL, status TEXT NOT NULL, ctx TEXT NOT NULL,
  cost_usd REAL NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS transitions (
  id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL, from_state TEXT NOT NULL,
  to_state TEXT NOT NULL, event TEXT NOT NULL, data TEXT, at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS agent_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL, role TEXT NOT NULL,
  direction TEXT NOT NULL, content TEXT NOT NULL, tokens_in INTEGER, tokens_out INTEGER,
  cost_usd REAL, at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS plans (
  run_id TEXT NOT NULL, version INTEGER NOT NULL, json TEXT NOT NULL, at TEXT NOT NULL,
  PRIMARY KEY (run_id, version));
CREATE TABLE IF NOT EXISTS pending_questions (
  id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL, kind TEXT NOT NULL,
  question TEXT NOT NULL, answer TEXT, asked_at TEXT NOT NULL, answered_at TEXT);
`;

const now = () => new Date().toISOString();

export class Store {
  private db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec(SCHEMA);
  }

  close(): void {
    this.db.close();
  }

  /** Underlying handle, shared with Memory / Queue so everything lives in one SQLite file. */
  get raw(): DatabaseSync {
    return this.db;
  }

  createRun(workItem: WorkItem, target: string): RunRow {
    const id = randomUUID().slice(0, 8);
    const t = now();
    this.db
      .prepare('INSERT INTO runs (id, work_item, target, state, status, ctx, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(id, JSON.stringify(workItem), target, 'planning', 'running', JSON.stringify(newCtx()), t, t);
    return this.getRun(id)!;
  }

  getRun(id: string): RunRow | undefined {
    const r = this.db.prepare('SELECT * FROM runs WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return r && toRun(r);
  }

  listRuns(): RunRow[] {
    return (this.db.prepare('SELECT * FROM runs ORDER BY created_at DESC').all() as Record<string, unknown>[]).map(toRun);
  }

  setStatus(id: string, status: RunStatus): void {
    this.db.prepare('UPDATE runs SET status = ?, updated_at = ? WHERE id = ?').run(status, now(), id);
  }

  /** Persist a transition and the new run state atomically, BEFORE the next stage's side effects run. */
  recordTransition(id: string, from: RunState, to: RunState, event: Event, ctx: RunCtx): void {
    this.db.exec('BEGIN');
    try {
      this.db
        .prepare('INSERT INTO transitions (run_id, from_state, to_state, event, data, at) VALUES (?,?,?,?,?,?)')
        .run(id, from, to, event.type, JSON.stringify(event), now());
      this.db.prepare('UPDATE runs SET state = ?, ctx = ?, updated_at = ? WHERE id = ?').run(to, JSON.stringify(ctx), now(), id);
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  transitions(id: string): { from: string; to: string; event: string; at: string }[] {
    return this.db
      .prepare('SELECT from_state AS "from", to_state AS "to", event, at FROM transitions WHERE run_id = ? ORDER BY id')
      .all(id) as never;
  }

  addMessage(
    id: string,
    role: string,
    direction: 'in' | 'out',
    content: string,
    usage?: { tokensIn?: number; tokensOut?: number; costUsd?: number },
  ): void {
    this.db
      .prepare('INSERT INTO agent_messages (run_id, role, direction, content, tokens_in, tokens_out, cost_usd, at) VALUES (?,?,?,?,?,?,?,?)')
      .run(id, role, direction, content, usage?.tokensIn ?? null, usage?.tokensOut ?? null, usage?.costUsd ?? null, now());
    if (usage?.costUsd) this.db.prepare('UPDATE runs SET cost_usd = cost_usd + ? WHERE id = ?').run(usage.costUsd, id);
  }

  messages(id: string): { role: string; direction: string; content: string }[] {
    return this.db.prepare('SELECT role, direction, content FROM agent_messages WHERE run_id = ? ORDER BY id').all(id) as never;
  }

  savePlan(id: string, plan: Plan): void {
    this.db.prepare('INSERT INTO plans (run_id, version, json, at) VALUES (?,?,?,?)').run(id, plan.planVersion, JSON.stringify(plan), now());
  }

  latestPlan(id: string): Plan | undefined {
    const r = this.db.prepare('SELECT json FROM plans WHERE run_id = ? ORDER BY version DESC LIMIT 1').get(id) as { json: string } | undefined;
    return r && (JSON.parse(r.json) as Plan);
  }

  addQuestion(runId: string, kind: QuestionRow['kind'], question: string): void {
    this.db.prepare('INSERT INTO pending_questions (run_id, kind, question, asked_at) VALUES (?,?,?,?)').run(runId, kind, question, now());
  }

  /** The oldest unanswered question of this kind, if any. */
  openQuestion(runId: string, kind: QuestionRow['kind']): QuestionRow | undefined {
    const r = this.db
      .prepare('SELECT * FROM pending_questions WHERE run_id = ? AND kind = ? AND answer IS NULL ORDER BY id LIMIT 1')
      .get(runId, kind) as Record<string, unknown> | undefined;
    return r && toQuestion(r);
  }

  /** Latest question of this kind whose text starts with `prefix` (answered or not). */
  findQuestion(runId: string, kind: QuestionRow['kind'], prefix: string): QuestionRow | undefined {
    const r = this.db
      .prepare("SELECT * FROM pending_questions WHERE run_id = ? AND kind = ? AND substr(question, 1, length(?)) = ? ORDER BY id DESC LIMIT 1")
      .get(runId, kind, prefix, prefix) as Record<string, unknown> | undefined;
    return r && toQuestion(r);
  }

  answerQuestion(id: number, answer: string): void {
    this.db.prepare('UPDATE pending_questions SET answer = ?, answered_at = ? WHERE id = ?').run(answer, now(), id);
  }

  answeredQuestions(runId: string, kind: QuestionRow['kind']): QuestionRow[] {
    return (
      this.db.prepare('SELECT * FROM pending_questions WHERE run_id = ? AND kind = ? AND answer IS NOT NULL ORDER BY id').all(runId, kind) as Record<
        string,
        unknown
      >[]
    ).map(toQuestion);
  }
}

function toRun(r: Record<string, unknown>): RunRow {
  return {
    id: r.id as string,
    workItem: JSON.parse(r.work_item as string),
    target: r.target as string,
    state: r.state as RunState,
    status: r.status as RunStatus,
    ctx: JSON.parse(r.ctx as string),
    costUsd: r.cost_usd as number,
    createdAt: r.created_at as string,
    updatedAt: r.updated_at as string,
  };
}

function toQuestion(r: Record<string, unknown>): QuestionRow {
  return {
    id: r.id as number,
    runId: r.run_id as string,
    kind: r.kind as QuestionRow['kind'],
    question: r.question as string,
    answer: (r.answer as string | null) ?? null,
  };
}
