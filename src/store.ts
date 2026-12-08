import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import type { Plan, WorkItem } from './domain.js';
import { newCtx, type Event, type RunCtx, type RunState } from './machine.js';
import { defaultRunOptions, RunOptionsSchema, type RunOptions } from './options.js';

export type RunStatus = 'running' | 'paused' | 'stopped' | 'done';

export interface RunRow {
  id: string;
  workItem: WorkItem;
  target: string;
  state: RunState;
  status: RunStatus;
  ctx: RunCtx;
  options: RunOptions;
  /** A human asked to cancel; the runner honours it at the next stage boundary. */
  cancelRequested: boolean;
  /** Hidden from the Live view by a human; still listed in History. */
  dismissed: boolean;
  costUsd: number;
  createdAt: string;
  updatedAt: string;
}

/** Extra, structured info shown with a question in the dashboard. */
export interface QuestionMeta {
  options?: string[];
  why?: string;
  /** Clarification round this question belongs to (1-based). */
  round?: number;
  /** The planner's understanding at the time it asked. */
  understanding?: string;
  /** Set when this question confirms one of the planner's assumptions with the human. */
  assumption?: string;
}

export interface QuestionRow {
  id: number;
  runId: string;
  kind: 'clarify' | 'gate' | 'budget';
  question: string;
  answer: string | null;
  meta: QuestionMeta | null;
  askedAt: string;
  answeredAt: string | null;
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
CREATE TABLE IF NOT EXISTS run_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL, at TEXT NOT NULL, line TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_run_log_run ON run_log (run_id, id);
`;

const now = () => new Date().toISOString();

export class Store {
  private db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec(SCHEMA);
    // Additive migrations for databases created before these columns existed.
    const cols = (this.db.prepare('PRAGMA table_info(runs)').all() as { name: string }[]).map((c) => c.name);
    if (!cols.includes('options')) this.db.exec("ALTER TABLE runs ADD COLUMN options TEXT NOT NULL DEFAULT '{}'");
    if (!cols.includes('cancel_requested')) this.db.exec('ALTER TABLE runs ADD COLUMN cancel_requested INTEGER NOT NULL DEFAULT 0');
    if (!cols.includes('dismissed')) this.db.exec('ALTER TABLE runs ADD COLUMN dismissed INTEGER NOT NULL DEFAULT 0');
    const qcols = (this.db.prepare('PRAGMA table_info(pending_questions)').all() as { name: string }[]).map((c) => c.name);
    if (!qcols.includes('meta')) this.db.exec('ALTER TABLE pending_questions ADD COLUMN meta TEXT');
  }

  close(): void {
    this.db.close();
  }

  /** Underlying handle, shared with Memory / Queue so everything lives in one SQLite file. */
  get raw(): DatabaseSync {
    return this.db;
  }

  createRun(workItem: WorkItem, target: string, options: Partial<RunOptions> = {}): RunRow {
    const id = randomUUID().slice(0, 8);
    const t = now();
    this.db
      .prepare('INSERT INTO runs (id, work_item, target, state, status, ctx, options, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(id, JSON.stringify(workItem), target, 'planning', 'running', JSON.stringify(newCtx()), JSON.stringify(RunOptionsSchema.parse({ ...defaultRunOptions(), ...options })), t, t);
    return this.getRun(id)!;
  }

  getRun(id: string): RunRow | undefined {
    const r = this.db.prepare('SELECT * FROM runs WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return r && toRun(r);
  }

  listRuns(): RunRow[] {
    return (this.db.prepare('SELECT * FROM runs ORDER BY created_at DESC').all() as Record<string, unknown>[]).map(toRun);
  }

  requestCancel(id: string): void {
    this.db.prepare('UPDATE runs SET cancel_requested = 1, updated_at = ? WHERE id = ?').run(now(), id);
  }

  /** Update the run context without a state transition (used for the environment-blocked marker). */
  setCtx(id: string, ctx: RunCtx): void {
    this.db.prepare('UPDATE runs SET ctx = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(ctx), now(), id);
  }

  setOptions(id: string, options: RunOptions): void {
    this.db.prepare('UPDATE runs SET options = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(options), now(), id);
  }

  setDismissed(id: string, dismissed: boolean): void {
    this.db.prepare('UPDATE runs SET dismissed = ? WHERE id = ?').run(dismissed ? 1 : 0, id);
  }

  addLog(runId: string, line: string): void {
    this.db.prepare('INSERT INTO run_log (run_id, at, line) VALUES (?,?,?)').run(runId, now(), line.slice(0, 4000));
  }

  /** Log lines after fterId (exclusive), oldest first. */
  getLog(runId: string, afterId = 0, limit = 500): { id: number; at: string; line: string }[] {
    return this.db.prepare('SELECT id, at, line FROM run_log WHERE run_id = ? AND id > ? ORDER BY id LIMIT ?').all(runId, afterId, limit) as never;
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

  addQuestion(runId: string, kind: QuestionRow['kind'], question: string, meta?: QuestionMeta): number {
    const r = this.db
      .prepare('INSERT INTO pending_questions (run_id, kind, question, meta, asked_at) VALUES (?,?,?,?,?)')
      .run(runId, kind, question, meta ? JSON.stringify(meta) : null, now());
    return Number(r.lastInsertRowid);
  }

  getQuestion(id: number): QuestionRow | undefined {
    const r = this.db.prepare('SELECT * FROM pending_questions WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return r && toQuestion(r);
  }

  /** All questions of a run (every kind), oldest first. */
  questions(runId: string): QuestionRow[] {
    return (this.db.prepare('SELECT * FROM pending_questions WHERE run_id = ? ORDER BY id').all(runId) as Record<string, unknown>[]).map(toQuestion);
  }

  /** Number of unanswered questions of this kind. */
  openCount(runId: string, kind: QuestionRow['kind']): number {
    return (this.db.prepare('SELECT COUNT(*) AS n FROM pending_questions WHERE run_id = ? AND kind = ? AND answer IS NULL').get(runId, kind) as { n: number }).n;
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
    options: RunOptionsSchema.parse(JSON.parse((r.options as string) || '{}')),
    cancelRequested: Boolean(r.cancel_requested),
    dismissed: Boolean(r.dismissed),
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
    meta: r.meta ? (JSON.parse(r.meta as string) as QuestionMeta) : null,
    askedAt: r.asked_at as string,
    answeredAt: (r.answered_at as string | null) ?? null,
  };
}
