import type { DatabaseSync } from 'node:sqlite';
import { execFileSync } from 'node:child_process';
import type { Plan, ServiceDescriptor, WorkItem } from './domain.js';
import { loadServices } from './services.js';

/**
 * System memory (spec §8). Lives in the same SQLite file as run state.
 *  - services:    code-derived index, rebuilt from git HEAD at each run start
 *  - decisions:   durable facts not derivable from code; written only after merge (or manually by a human)
 *  - conventions: per-stack rules; reviewer findings are PROPOSED here and a human accepts them
 *  - memory_fts:  keyword retrieval (FTS5). `Embedder` is the seam for vector retrieval.
 */
export type DecisionStatus = 'active' | 'superseded' | 'stale';

export interface Decision {
  id: number;
  title: string;
  rationale: string;
  runId: string | null;
  planVersion: number | null;
  files: string[];
  status: DecisionStatus;
  source: 'run' | 'manual';
  createdAt: string;
  updatedAt: string;
}

export interface Convention {
  id: number;
  stack: string;
  rule: string;
  status: 'proposed' | 'accepted' | 'rejected';
  source: string;
  createdAt: string;
}

/** Plug a real embedding model in here to add semantic retrieval next to FTS. */
export interface Embedder {
  embed(texts: string[]): Promise<number[][]>;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS mem_services (name TEXT PRIMARY KEY, json TEXT NOT NULL, head TEXT, indexed_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS mem_decisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, rationale TEXT NOT NULL, run_id TEXT, plan_version INTEGER,
  files TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL DEFAULT 'active', source TEXT NOT NULL DEFAULT 'run',
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS mem_conventions (
  id INTEGER PRIMARY KEY AUTOINCREMENT, stack TEXT NOT NULL, rule TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'proposed',
  source TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS mem_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(kind UNINDEXED, ref UNINDEXED, text);
`;

const now = () => new Date().toISOString();

export class Memory {
  constructor(private readonly db: DatabaseSync) {
    this.db.exec(SCHEMA);
  }

  // ---------- code-derived index ----------
  /**
   * Re-index services from the target's current HEAD and flag decisions whose referenced files
   * changed since the last index (commits not made by the factory included).
   */
  reindex(target: string): { services: ServiceDescriptor[]; head: string; staled: number } {
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: target, encoding: 'utf8' }).trim();
    const services = loadServices(target);
    const prev = (this.db.prepare("SELECT value FROM mem_meta WHERE key = ?").get(`head:${target}`) as { value: string } | undefined)?.value;
    let staled = 0;
    if (prev && prev !== head) {
      let changed: string[] = [];
      try {
        changed = execFileSync('git', ['diff', '--name-only', `${prev}..${head}`], { cwd: target, encoding: 'utf8' }).split(/\r?\n/).filter(Boolean);
      } catch {
        /* previous head no longer reachable: leave decisions alone */
      }
      if (changed.length) {
        for (const d of this.listDecisions('active')) {
          if (d.files.some((f) => changed.includes(f))) {
            this.setDecisionStatus(d.id, 'stale');
            staled++;
          }
        }
      }
    }
    this.db.prepare('INSERT INTO mem_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(`head:${target}`, head);
    for (const s of services) {
      this.db
        .prepare('INSERT INTO mem_services (name, json, head, indexed_at) VALUES (?,?,?,?) ON CONFLICT(name) DO UPDATE SET json = excluded.json, head = excluded.head, indexed_at = excluded.indexed_at')
        .run(s.name, JSON.stringify(s), head, now());
      this.fts('service', s.name, `${s.name} ${s.stack} ${s.path} ${s.contract?.path ?? ''} depends on ${s.dependsOn.join(' ')}`);
    }
    return { services, head, staled };
  }

  listServices(): ServiceDescriptor[] {
    return (this.db.prepare('SELECT json FROM mem_services ORDER BY name').all() as { json: string }[]).map((r) => JSON.parse(r.json));
  }

  // ---------- decisions ----------
  /** Called by the orchestrator after merge. `files` = files the merged PR touched. */
  recordMerged(runId: string, plan: Plan, files: string[]): Decision[] {
    const out: Decision[] = [];
    for (const d of plan.decisions) out.push(this.addDecision({ title: d.title, rationale: d.rationale, runId, planVersion: plan.planVersion, files, source: 'run' }));
    return out;
  }

  addDecision(i: { title: string; rationale: string; runId?: string | null; planVersion?: number | null; files?: string[]; source?: 'run' | 'manual' }): Decision {
    const t = now();
    const r = this.db
      .prepare('INSERT INTO mem_decisions (title, rationale, run_id, plan_version, files, source, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(i.title, i.rationale, i.runId ?? null, i.planVersion ?? null, JSON.stringify(i.files ?? []), i.source ?? 'manual', t, t);
    const id = Number(r.lastInsertRowid);
    this.fts('decision', String(id), `${i.title} ${i.rationale}`);
    return this.getDecision(id)!;
  }

  getDecision(id: number): Decision | undefined {
    const r = this.db.prepare('SELECT * FROM mem_decisions WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return r && toDecision(r);
  }

  listDecisions(status?: DecisionStatus): Decision[] {
    const rows = status
      ? this.db.prepare('SELECT * FROM mem_decisions WHERE status = ? ORDER BY id DESC').all(status)
      : this.db.prepare('SELECT * FROM mem_decisions ORDER BY id DESC').all();
    return (rows as Record<string, unknown>[]).map(toDecision);
  }

  updateDecision(id: number, patch: { title?: string; rationale?: string; status?: DecisionStatus }): Decision {
    const cur = this.getDecision(id);
    if (!cur) throw new Error(`Unknown decision ${id}`);
    const next = { ...cur, ...patch };
    this.db.prepare('UPDATE mem_decisions SET title = ?, rationale = ?, status = ?, updated_at = ? WHERE id = ?').run(next.title, next.rationale, next.status, now(), id);
    this.db.prepare("DELETE FROM memory_fts WHERE kind = 'decision' AND ref = ?").run(String(id));
    this.fts('decision', String(id), `${next.title} ${next.rationale}`);
    return this.getDecision(id)!;
  }

  deleteDecision(id: number): void {
    this.db.prepare('DELETE FROM mem_decisions WHERE id = ?').run(id);
    this.db.prepare("DELETE FROM memory_fts WHERE kind = 'decision' AND ref = ?").run(String(id));
  }

  setDecisionStatus(id: number, status: DecisionStatus): void {
    this.updateDecision(id, { status });
  }

  // ---------- conventions (per-stack rules, grown from review findings) ----------
  proposeConvention(stack: string, rule: string, source: string): Convention {
    const r = this.db.prepare('INSERT INTO mem_conventions (stack, rule, status, source, created_at) VALUES (?,?,?,?,?)').run(stack, rule, 'proposed', source, now());
    return this.getConvention(Number(r.lastInsertRowid))!;
  }
  getConvention(id: number): Convention | undefined {
    const r = this.db.prepare('SELECT * FROM mem_conventions WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return r && toConvention(r);
  }
  listConventions(status?: Convention['status']): Convention[] {
    const rows = status
      ? this.db.prepare('SELECT * FROM mem_conventions WHERE status = ? ORDER BY id DESC').all(status)
      : this.db.prepare('SELECT * FROM mem_conventions ORDER BY id DESC').all();
    return (rows as Record<string, unknown>[]).map(toConvention);
  }
  setConventionStatus(id: number, status: Convention['status']): void {
    this.db.prepare('UPDATE mem_conventions SET status = ? WHERE id = ?').run(status, id);
    this.db.prepare("DELETE FROM memory_fts WHERE kind = 'convention' AND ref = ?").run(String(id));
    if (status === 'accepted') {
      const c = this.getConvention(id)!;
      this.fts('convention', String(id), `${c.stack} ${c.rule}`);
    }
  }
  acceptedRules(stack: string): string[] {
    return this.listConventions('accepted').filter((c) => c.stack === stack || c.stack === '*').map((c) => c.rule);
  }

  // ---------- retrieval ----------
  search(query: string, limit = 8): { kind: string; ref: string; text: string }[] {
    const q = toFtsQuery(query);
    if (!q) return [];
    return this.db.prepare('SELECT kind, ref, text FROM memory_fts WHERE memory_fts MATCH ? ORDER BY rank LIMIT ?').all(q, limit) as never;
  }

  /** What the planner should know before planning: relevant active decisions + accepted rules. */
  planningContext(workItem: WorkItem): string {
    const hits = this.search(`${workItem.title} ${workItem.description}`, 8).filter((h) => h.kind === 'decision');
    const decisions = hits.map((h) => this.getDecision(Number(h.ref))).filter((d): d is Decision => !!d && d.status === 'active');
    const stale = hits.map((h) => this.getDecision(Number(h.ref))).filter((d): d is Decision => !!d && d.status === 'stale');
    const lines: string[] = [];
    if (decisions.length) lines.push('Prior decisions (still active):', ...decisions.map((d) => `- ${d.title}: ${d.rationale}`));
    if (stale.length) lines.push('Prior decisions whose files changed since (verify before relying on them):', ...stale.map((d) => `- ${d.title}: ${d.rationale}`));
    return lines.join('\n');
  }

  private fts(kind: string, ref: string, text: string): void {
    this.db.prepare('DELETE FROM memory_fts WHERE kind = ? AND ref = ?').run(kind, ref);
    this.db.prepare('INSERT INTO memory_fts (kind, ref, text) VALUES (?,?,?)').run(kind, ref, text);
  }
}

/** Turn free text into a safe FTS5 OR-query of its distinctive words. */
function toFtsQuery(text: string): string {
  const words = [...new Set(text.toLowerCase().match(/[a-z0-9]{4,}/g) ?? [])].slice(0, 24);
  return words.map((w) => `"${w}"`).join(' OR ');
}

function toDecision(r: Record<string, unknown>): Decision {
  return {
    id: r.id as number,
    title: r.title as string,
    rationale: r.rationale as string,
    runId: (r.run_id as string | null) ?? null,
    planVersion: (r.plan_version as number | null) ?? null,
    files: JSON.parse(r.files as string),
    status: r.status as DecisionStatus,
    source: r.source as 'run' | 'manual',
    createdAt: r.created_at as string,
    updatedAt: r.updated_at as string,
  };
}
function toConvention(r: Record<string, unknown>): Convention {
  return { id: r.id as number, stack: r.stack as string, rule: r.rule as string, status: r.status as Convention['status'], source: r.source as string, createdAt: r.created_at as string };
}
