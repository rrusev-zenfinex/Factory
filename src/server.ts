import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import type { Memory } from './memory.js';
import type { Queue } from './queue.js';
import type { Store } from './store.js';

export interface ServerOptions {
  store: Store;
  memory: Memory;
  queue: Queue;
  /** 0 = ephemeral port (read it back from the returned `port`). */
  port: number;
  /** When set, every mutating request (POST/PATCH/DELETE) must send `x-factory-token: <token>`. */
  token?: string;
  /** Called after a question was answered, so the main process can resume the run. */
  onAnswer?: (runId: string) => void;
  /** Directory of the built dashboard. Defaults to <repo>/dashboard/dist. */
  staticDir?: string;
}

export interface RunningServer {
  port: number;
  close(): Promise<void>;
}

const MAX_BODY = 1024 * 1024;

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.map': 'application/json; charset=utf-8',
};

const AnswerBody = z.object({ answer: z.string().min(1).max(20_000) });
const QueueBody = z.object({ adapter: z.string().min(1).max(64), ref: z.string().min(1).max(50_000), target: z.string().min(1).max(1024) });
const DecisionCreate = z.object({ title: z.string().min(1).max(500), rationale: z.string().min(1).max(20_000), files: z.array(z.string()).max(200).optional() });
const DecisionPatch = z.object({
  title: z.string().min(1).max(500).optional(),
  rationale: z.string().min(1).max(20_000).optional(),
  status: z.enum(['active', 'superseded', 'stale']).optional(),
});
const ConventionCreate = z.object({ stack: z.string().min(1).max(64), rule: z.string().min(1).max(5_000) });
const ConventionPatch = z.object({ status: z.enum(['proposed', 'accepted', 'rejected']) });

export function startServer(opts: ServerOptions): Promise<RunningServer> {
  const { store, memory, queue } = opts;
  const db = store.raw;
  const staticDir = resolve(opts.staticDir ?? join(dirname(fileURLToPath(import.meta.url)), '..', 'dashboard', 'dist'));

  // ---------- read models ----------
  const runSummary = (r: NonNullable<ReturnType<Store['getRun']>>) => ({
    id: r.id,
    title: r.workItem.title,
    type: r.workItem.type,
    target: r.target,
    state: r.state,
    status: r.status,
    costUsd: r.costUsd,
    counters: r.ctx.counters,
    uiAffected: r.ctx.uiAffected,
    escalationReason: r.ctx.escalationReason ?? null,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  });

  function runDetail(id: string) {
    const run = store.getRun(id);
    if (!run) return undefined;
    const plans = (db.prepare('SELECT version, json, at FROM plans WHERE run_id = ? ORDER BY version').all(id) as { version: number; json: string; at: string }[]).map(
      (p) => ({ version: p.version, at: p.at, plan: JSON.parse(p.json) }),
    );
    const questions = db.prepare('SELECT id, kind, question, answer, asked_at AS askedAt, answered_at AS answeredAt FROM pending_questions WHERE run_id = ? ORDER BY id').all(id);
    const messages = db
      .prepare('SELECT id, role, direction, content, tokens_in AS tokensIn, tokens_out AS tokensOut, cost_usd AS costUsd, at FROM agent_messages WHERE run_id = ? ORDER BY id')
      .all(id);
    return { run: { ...runSummary(run), workItem: run.workItem, ctx: run.ctx }, transitions: store.transitions(id), messages, plans, questions };
  }

  function stats() {
    const perDay = db
      .prepare("SELECT substr(at, 1, 10) AS day, ROUND(SUM(COALESCE(cost_usd, 0)), 6) AS costUsd, COALESCE(SUM(tokens_in), 0) AS tokensIn, COALESCE(SUM(tokens_out), 0) AS tokensOut FROM agent_messages GROUP BY day ORDER BY day DESC")
      .all();
    const perRole = db
      .prepare('SELECT role, ROUND(SUM(COALESCE(cost_usd, 0)), 6) AS costUsd, COUNT(*) AS messages FROM agent_messages GROUP BY role ORDER BY costUsd DESC')
      .all();
    const runs = store.listRuns();
    const byState: Record<string, number> = {};
    const loops = { integration: 0, gates: 0, review: 0, ui: 0, ci: 0 } as Record<string, number>;
    for (const r of runs) {
      byState[r.state] = (byState[r.state] ?? 0) + 1;
      for (const [k, v] of Object.entries(r.ctx.counters)) loops[k] = (loops[k] ?? 0) + v;
    }
    const escalations = (db.prepare("SELECT COUNT(*) AS n FROM transitions WHERE to_state = 'escalated'").get() as { n: number }).n;
    return { totalCostUsd: runs.reduce((s, r) => s + r.costUsd, 0), runs: runs.length, byState, loopRounds: loops, escalations, perDay, perRole };
  }

  function inbox() {
    return db
      .prepare(
        `SELECT q.id AS questionId, q.run_id AS runId, q.kind, q.question, q.asked_at AS askedAt, r.work_item AS workItem, r.state
         FROM pending_questions q JOIN runs r ON r.id = q.run_id
         WHERE q.answer IS NULL ORDER BY q.id`,
      )
      .all()
      .map((row) => {
        const { workItem, ...rest } = row as Record<string, unknown> & { workItem: string };
        return { ...rest, title: (JSON.parse(workItem) as { title: string }).title };
      });
  }

  // ---------- routing ----------
  async function route(req: IncomingMessage, url: URL): Promise<{ status: number; body: unknown }> {
    const method = req.method ?? 'GET';
    const path = url.pathname;
    const seg = path.split('/').filter(Boolean); // ['api', ...]
    const ok = (body: unknown, status = 200) => ({ status, body });
    const mutating = method === 'POST' || method === 'PATCH' || method === 'DELETE';

    if (mutating) {
      if (opts.token && req.headers['x-factory-token'] !== opts.token) throw new HttpError(401, 'missing or invalid x-factory-token');
      const origin = req.headers.origin;
      if (origin) {
        let originHost: string | undefined;
        try {
          originHost = new URL(origin).host;
        } catch {
          /* fall through to rejection */
        }
        if (originHost !== req.headers.host) throw new HttpError(403, 'cross-origin requests are not allowed');
      }
    }
    const body = async <T>(schema: z.ZodType<T>): Promise<T> => {
      const raw = await readJson(req);
      const parsed = schema.safeParse(raw);
      if (!parsed.success) throw new HttpError(400, z.prettifyError(parsed.error));
      return parsed.data;
    };
    const idParam = (s: string | undefined): number => {
      const n = Number(s);
      if (!Number.isInteger(n) || n <= 0) throw new HttpError(400, 'invalid id');
      return n;
    };

    if (seg[0] !== 'api') throw new HttpError(404, 'not found');

    // runs
    if (seg[1] === 'runs' && seg.length === 2 && method === 'GET') return ok(store.listRuns().map(runSummary));
    if (seg[1] === 'runs' && seg.length === 3 && method === 'GET') {
      const d = runDetail(seg[2]!);
      if (!d) throw new HttpError(404, 'unknown run');
      return ok(d);
    }
    if (seg[1] === 'runs' && seg[3] === 'answer' && seg.length === 4 && method === 'POST') {
      const runId = seg[2]!;
      const run = store.getRun(runId);
      if (!run) throw new HttpError(404, 'unknown run');
      const { answer } = await body(AnswerBody);
      // Prefer the question kind that matches the state the run is parked in; fall back to any open one.
      const preferred = run.state === 'awaiting_plan_gate' ? 'gate' : 'clarify';
      // A pending budget question blocks the run before any stage handler, so it is answered first.
      const q = store.openQuestion(runId, 'budget') ?? store.openQuestion(runId, preferred) ?? store.openQuestion(runId, preferred === 'gate' ? 'clarify' : 'gate');
      if (!q) throw new HttpError(409, 'run has no open question');
      store.answerQuestion(q.id, answer);
      opts.onAnswer?.(runId);
      return ok({ answered: q.id, runId });
    }
    if (seg[1] === 'stats' && method === 'GET') return ok(stats());
    if (seg[1] === 'inbox' && method === 'GET') return ok(inbox());

    // queue
    if (seg[1] === 'queue' && seg.length === 2) {
      if (method === 'GET') return ok(queue.list());
      if (method === 'POST') return ok(queue.enqueue(await body(QueueBody)), 201);
    }

    // memory
    if (seg[1] === 'memory') {
      if (seg[2] === 'services' && method === 'GET') return ok(memory.listServices());
      if (seg[2] === 'search' && method === 'GET') return ok(memory.search(url.searchParams.get('q') ?? '', 20));
      if (seg[2] === 'decisions') {
        if (seg.length === 3 && method === 'GET') {
          const status = url.searchParams.get('status');
          return ok(memory.listDecisions(status === 'active' || status === 'superseded' || status === 'stale' ? status : undefined));
        }
        if (seg.length === 3 && method === 'POST') return ok(memory.addDecision({ ...(await body(DecisionCreate)), source: 'manual' }), 201);
        if (seg.length === 4) {
          const id = idParam(seg[3]);
          if (!memory.getDecision(id)) throw new HttpError(404, 'unknown decision');
          if (method === 'GET') return ok(memory.getDecision(id));
          if (method === 'PATCH') return ok(memory.updateDecision(id, await body(DecisionPatch)));
          if (method === 'DELETE') {
            memory.deleteDecision(id);
            return ok({ deleted: id });
          }
        }
      }
      if (seg[2] === 'conventions') {
        if (seg.length === 3 && method === 'GET') {
          const s = url.searchParams.get('status');
          return ok(memory.listConventions(s === 'proposed' || s === 'accepted' || s === 'rejected' ? s : undefined));
        }
        if (seg.length === 3 && method === 'POST') {
          const c = await body(ConventionCreate);
          return ok(memory.proposeConvention(c.stack, c.rule, 'manual'), 201);
        }
        if (seg.length === 4 && method === 'PATCH') {
          const id = idParam(seg[3]);
          if (!memory.getConvention(id)) throw new HttpError(404, 'unknown convention');
          memory.setConventionStatus(id, (await body(ConventionPatch)).status);
          return ok(memory.getConvention(id));
        }
      }
    }
    throw new HttpError(404, 'not found');
  }

  // ---------- static files ----------
  function serveStatic(url: URL, res: ServerResponse): boolean {
    if (!existsSync(staticDir)) return false;
    let rel: string;
    try {
      rel = decodeURIComponent(url.pathname);
    } catch {
      return false;
    }
    if (rel.includes('\0')) return false;
    let file = resolve(staticDir, '.' + (rel === '/' ? '/index.html' : rel));
    // Path traversal guard: the resolved file must stay inside staticDir.
    if (file !== staticDir && !file.startsWith(staticDir + sep)) return false;
    if (!existsSync(file) || !statSync(file).isFile()) {
      // SPA fallback for extension-less routes only.
      if (extname(rel)) return false;
      file = join(staticDir, 'index.html');
      if (!existsSync(file)) return false;
    }
    res.writeHead(200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream', 'x-content-type-options': 'nosniff' });
    res.end(readFileSync(file));
    return true;
  }

  const server = createServer((req, res) => {
    const send = (status: number, body: unknown) => {
      const text = JSON.stringify(body);
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'x-content-type-options': 'nosniff', 'cache-control': 'no-store' });
      res.end(text);
    };
    void (async () => {
      try {
        const url = new URL(req.url ?? '/', 'http://localhost');
        if (url.pathname.startsWith('/api/') || url.pathname === '/api') {
          const r = await route(req, url);
          send(r.status, r.body);
        } else if (req.method === 'GET' || req.method === 'HEAD') {
          if (!serveStatic(url, res)) send(404, { error: 'not found' });
        } else {
          send(405, { error: 'method not allowed' });
        }
      } catch (e) {
        if (e instanceof HttpError) send(e.status, { error: e.message });
        else {
          console.error(e);
          send(500, { error: 'internal error' });
        }
      }
    })();
  });

  return new Promise((resolveStart, reject) => {
    server.once('error', reject);
    server.listen(opts.port, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : opts.port;
      resolveStart({
        port,
        close: () =>
          new Promise<void>((r) => {
            server.closeAllConnections();
            server.close(() => r());
          }),
      });
    });
  });
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const ct = (req.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
  if (ct !== 'application/json') throw new HttpError(415, 'content-type must be application/json');
  const declared = Number(req.headers['content-length'] ?? 0);
  if (declared > MAX_BODY) throw new HttpError(413, 'body too large');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    const buf = c as Buffer;
    size += buf.length;
    if (size > MAX_BODY) throw new HttpError(413, 'body too large');
    chunks.push(buf);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'invalid JSON');
  }
}
