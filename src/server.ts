import { TERMINAL_STATES } from './machine.js';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import type { Memory } from './memory.js';
import { RunOptionsSchema, SettingsSchema } from './options.js';
import type { Queue } from './queue.js';
import { loadServices } from './services.js';
import type { SettingsStore } from './settings.js';
import type { Controller } from './worker.js';
import type { Store } from './store.js';

export interface ServerOptions {
  store: Store;
  memory: Memory;
  queue: Queue;
  /** Dashboard-editable settings (targets, defaults, caps, gate rules, models). */
  settings: SettingsStore;
  /** Lets the dashboard wake the worker and resume / cancel / requeue runs. */
  controller?: Controller;
  /** Where run workspaces live (<workRoot>/<runId>/a|b|c). Needed for diff and artifacts. */
  workRoot?: string;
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
const QueueBody = z.object({
  adapter: z.string().min(1).max(64),
  ref: z.string().min(1).max(50_000),
  /** Name of a registered target (Settings). Raw paths are refused. */
  target: z.string().min(1).max(1024),
  options: RunOptionsSchema.partial().optional(),
});
const QuestionAnswerBody = z.object({
  /** Free text (clarify / budget) or, for a plan gate, the explicit decision. */
  answer: z.string().max(20_000).optional(),
  action: z.enum(['approve', 'reject', 'revise']).optional(),
});
const RequeueBody = z.object({ guidance: z.string().max(20_000).default('') });
const ValidateBody = z.object({ path: z.string().min(1).max(1024) });
const ReindexBody = z.object({ target: z.string().min(1).max(1024) });
const WorkerBody = z.object({ enabled: z.boolean() });
const DecisionCreate = z.object({ title: z.string().min(1).max(500), rationale: z.string().min(1).max(20_000), files: z.array(z.string()).max(200).optional() });
const DecisionPatch = z.object({
  title: z.string().min(1).max(500).optional(),
  rationale: z.string().min(1).max(20_000).optional(),
  status: z.enum(['active', 'superseded', 'stale']).optional(),
});
const ConventionCreate = z.object({ stack: z.string().min(1).max(64), rule: z.string().min(1).max(5_000) });
const ConventionPatch = z.object({ status: z.enum(['proposed', 'accepted', 'rejected']) });

export function startServer(opts: ServerOptions): Promise<RunningServer> {
  const { store, memory, queue, settings } = opts;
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
    dismissed: r.dismissed,
    blocked: r.ctx.blocked ?? null,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  });

  function runDetail(id: string) {
    const run = store.getRun(id);
    if (!run) return undefined;
    const plans = (db.prepare('SELECT version, json, at FROM plans WHERE run_id = ? ORDER BY version').all(id) as { version: number; json: string; at: string }[]).map(
      (p) => ({ version: p.version, at: p.at, plan: JSON.parse(p.json) }),
    );
    const questions = store.questions(id);
    const messages = db
      .prepare('SELECT id, role, direction, content, tokens_in AS tokensIn, tokens_out AS tokensOut, cost_usd AS costUsd, at FROM agent_messages WHERE run_id = ? ORDER BY id')
      .all(id);
    return { run: { ...runSummary(run), workItem: run.workItem, ctx: run.ctx, options: run.options }, transitions: store.transitions(id), messages, plans, questions };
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
    return inboxQuestions().concat(inboxBlocked() as never);
  }

  /** Runs paused because the machine (not the code) stopped a stage: a human fixes the environment and retries. */
  function inboxBlocked() {
    return store
      .listRuns()
      .filter((r) => r.status === 'paused' && r.ctx.blocked && !r.cancelRequested)
      .map((r) => ({ questionId: 0, runId: r.id, kind: 'environment', question: r.ctx.blocked!, meta: null, askedAt: r.updatedAt, title: r.workItem.title, state: r.state }));
  }

  function inboxQuestions() {
    return db
      .prepare(
        `SELECT q.id AS questionId, q.run_id AS runId, q.kind, q.question, q.meta, q.asked_at AS askedAt, r.work_item AS workItem, r.state
         FROM pending_questions q JOIN runs r ON r.id = q.run_id
         WHERE q.answer IS NULL ORDER BY q.id`,
      )
      .all()
      .map((row) => {
        const { workItem, meta, ...rest } = row as Record<string, unknown> & { workItem: string; meta: string | null };
        return { ...rest, meta: meta ? JSON.parse(meta) : null, title: (JSON.parse(workItem) as { title: string }).title };
      });
  }

  // ---------- routing ----------
  async function route(req: IncomingMessage, url: URL): Promise<{ status: number; body: unknown }> {
    const method = req.method ?? 'GET';
    const path = url.pathname;
    const seg = path.split('/').filter(Boolean); // ['api', ...]
    const ok = (body: unknown, status = 200) => ({ status, body });
    const mutating = method === 'POST' || method === 'PATCH' || method === 'DELETE' || method === 'PUT';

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
      opts.controller?.resume(runId);
      return ok({ answered: q.id, runId });
    }
    // Answer one specific question (the planning chat). Plan gates take an explicit decision, never guessed from prose.
    if (seg[1] === 'questions' && seg[3] === 'answer' && seg.length === 4 && method === 'POST') {
      const q = store.getQuestion(idParam(seg[2]));
      if (!q) throw new HttpError(404, 'unknown question');
      if (q.answer !== null) throw new HttpError(409, 'question already answered');
      const b = await body(QuestionAnswerBody);
      let text = b.answer?.trim() ?? '';
      if (q.kind === 'gate') {
        if (!b.action) throw new HttpError(400, 'a plan gate needs action: approve, reject or revise');
        if (b.action === 'revise' && !text) throw new HttpError(400, 'say what should change');
        text = b.action === 'approve' ? 'yes' : b.action === 'reject' ? 'no' : `revise: ${text}`;
      } else if (!text) throw new HttpError(400, 'answer is empty');
      store.answerQuestion(q.id, text);
      opts.onAnswer?.(q.runId);
      // Adopts the run again if the server was restarted while it waited for this answer.
      if (store.openCount(q.runId, q.kind) === 0) opts.controller?.resume(q.runId);
      return ok({ answered: q.id, runId: q.runId, remaining: store.openCount(q.runId, q.kind) });
    }
    if (seg[1] === 'stats' && method === 'GET') return ok(stats());
    if (seg[1] === 'inbox' && method === 'GET') return ok(inbox());

    // queue
    if (seg[1] === 'queue' && seg.length === 2) {
      if (method === 'GET') return ok(queue.list());
      if (method === 'POST') {
        const b = await body(QueueBody);
        // The dashboard can launch agents in a directory, so only registered targets are accepted.
        const target = settings.resolveTarget(b.target);
        if (!target) throw new HttpError(400, `unknown target "${b.target}": register it under Settings first`);
        const merged = { ...settings.get().defaults, ...(b.options ?? {}) };
        const item = queue.enqueue({ adapter: b.adapter, ref: b.ref, target, options: { ...b.options, createPr: merged.createPr, reviewPlan: merged.reviewPlan } });
        opts.controller?.wake();
        return ok(item, 201);
      }
    }
    if (seg[1] === 'queue' && seg[3] === 'cancel' && seg.length === 4 && method === 'POST') {
      const id = idParam(seg[2]);
      if (!queue.cancel(id)) throw new HttpError(409, 'only queued items can be cancelled (cancel the run instead)');
      return ok({ cancelled: id });
    }

    // run controls
    if (seg[1] === 'runs' && seg[3] === 'dismiss' && seg.length === 4 && method === 'POST') {
      const run = store.getRun(seg[2]!);
      if (!run) throw new HttpError(404, 'unknown run');
      if (!TERMINAL_STATES.has(run.state)) throw new HttpError(409, 'only finished runs can be removed from Live (cancel the run first)');
      store.setDismissed(run.id, true);
      return ok({ dismissed: run.id });
    }
    if (seg[1] === 'runs' && seg.length === 4 && method === 'POST' && ['resume', 'cancel', 'requeue', 'postmerge', 'merge', 'continue-real'].includes(seg[3]!)) {
      const runId = seg[2]!;
      const run = store.getRun(runId);
      if (!run) throw new HttpError(404, 'unknown run');
      const c = opts.controller;
      if (!c) throw new HttpError(503, 'no worker attached to this server');
      if (seg[3] === 'postmerge') {
        const { reportPostMergeFailure } = await import('./github.js');
        if (!run.ctx.prRef?.startsWith('http')) throw new HttpError(409, 'run has no real PR');
        return ok(reportPostMergeFailure({ prRef: run.ctx.prRef, runId, title: run.workItem.title, target: run.target, queue }));
      }
      const r = seg[3] === 'resume' ? c.resume(runId) : seg[3] === 'merge' ? c.mergeRun(runId) : seg[3] === 'continue-real' ? c.continueReal(runId) : seg[3] === 'cancel' ? c.cancel(runId) : c.requeue(runId, (await body(RequeueBody)).guidance);
      if (!r.ok) throw new HttpError(409, r.message);
      return ok(r);
    }
    if (seg[1] === 'runs' && seg[3] === 'log' && seg.length === 4 && method === 'GET') {
      if (!store.getRun(seg[2]!)) throw new HttpError(404, 'unknown run');
      return ok(store.getLog(seg[2]!, Number(url.searchParams.get('after') ?? 0) || 0));
    }
    if (seg[1] === 'runs' && seg[3] === 'diff' && seg.length === 4 && method === 'GET') {
      const run = store.getRun(seg[2]!);
      if (!run) throw new HttpError(404, 'unknown run');
      const a = opts.workRoot ? join(opts.workRoot, run.id, 'a') : undefined;
      if (!a || !existsSync(a)) return ok({ diff: null, note: 'workspace no longer exists' });
      const out = await sh('git', ['diff', '--no-color', `${(await sh('git', ['merge-base', 'HEAD', 'main'], a)).trim() || 'HEAD~1'}...HEAD`], a);
      return ok({ diff: out.length > 400_000 ? out.slice(0, 400_000) + '\n… truncated' : out });
    }
    if (seg[1] === 'runs' && seg[3] === 'artifacts' && method === 'GET') {
      const run = store.getRun(seg[2]!);
      if (!run) throw new HttpError(404, 'unknown run');
      const dir = opts.workRoot ? join(opts.workRoot, run.id, 'c', 'artifacts') : undefined;
      if (seg.length === 4) {
        const files = dir && existsSync(dir) ? readdirSync(dir).filter((f) => /\.(png)$/i.test(f)) : [];
        return ok(files);
      }
      // Single file: strictly a bare file name inside the artifacts directory.
      const name = decodeURIComponent(seg[4] ?? '');
      if (!dir || !/^[\w.-]+\.png$/i.test(name) || !existsSync(join(dir, name))) throw new HttpError(404, 'no such artifact');
      return { status: 200, body: { __file: join(dir, name) } };
    }

    // settings, doctor, targets, worker
    if (seg[1] === 'settings' && seg.length === 2) {
      if (method === 'GET') return ok(settings.get());
      if (method === 'PUT') {
        try {
          return ok(settings.set(await readJson(req)));
        } catch (e) {
          if (e instanceof HttpError) throw e;
          throw new HttpError(400, (e as Error).message);
        }
      }
    }
    if (seg[1] === 'skills' && seg.length === 2) {
      if (method === 'GET') return ok(settings.skills());
      if (method === 'PUT') {
        try {
          return ok(settings.setSkills(await readJson(req)));
        } catch (e) {
          if (e instanceof HttpError) throw e;
          throw new HttpError(400, (e as Error).message);
        }
      }
    }
    if (seg[1] === 'doctor' && method === 'GET') return ok(await doctor());
    if (seg[1] === 'targets' && seg[2] === 'validate' && method === 'POST') {
      const { path } = await body(ValidateBody);
      if (!existsSync(join(path, '.git'))) return ok({ ok: false, error: 'not a git repository (no .git found)', services: [] });
      try {
        const services = loadServices(path).map((s) => ({ name: s.name, stack: s.stack, ports: s.ports, ui: !!s.ui }));
        return ok({ ok: true, services, warning: services.length ? null : 'no services/*/service.yaml found; the factory will have nothing to build against' });
      } catch (e) {
        return ok({ ok: false, error: (e as Error).message, services: [] });
      }
    }
    if (seg[1] === 'worker' && seg.length === 2) {
      if (method === 'GET') return ok({ ...(opts.controller?.status() ?? { running: false, active: null }), enabled: settings.get().workerEnabled });
      if (method === 'POST') {
        settings.set({ ...settings.get(), workerEnabled: (await body(WorkerBody)).enabled });
        opts.controller?.wake();
        return ok({ enabled: settings.get().workerEnabled });
      }
    }

    // memory
    if (seg[1] === 'memory') {
      if (seg[2] === 'reindex' && method === 'POST') {
        const target = settings.resolveTarget((await body(ReindexBody)).target);
        if (!target) throw new HttpError(400, 'unknown target');
        const r = memory.reindex(target);
        return ok({ services: r.services.length, head: r.head, staled: r.staled });
      }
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
          const file = (r.body as { __file?: string } | null)?.__file;
          if (file) {
            res.writeHead(200, { 'content-type': 'image/png', 'x-content-type-options': 'nosniff', 'cache-control': 'no-store' });
            res.end(readFileSync(file));
          } else send(r.status, r.body);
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

function sh(cmd: string, args: string[], cwd?: string, timeoutMs = 15_000): Promise<string> {
  return new Promise((res) => {
    let out = '';
    let p;
    try {
      p = spawn(cmd, args, { cwd, shell: false, windowsHide: true });
    } catch {
      return res('');
    }
    const timer = setTimeout(() => p.kill(), timeoutMs);
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (out += d));
    p.on('error', () => res(''));
    p.on('close', (code) => {
      clearTimeout(timer);
      res(code === 0 || out ? out : '');
    });
  });
}

/** Environment checks shown on the Settings page. Each is independent; none throws. */
async function doctor() {
  const check = async (name: string, fn: () => Promise<{ ok: boolean; detail: string }>) => {
    try {
      return { name, ...(await fn()) };
    } catch (e) {
      return { name, ok: false, detail: (e as Error).message };
    }
  };
  const first = (s: string) => s.split('\n').find((l) => l.trim())?.trim() ?? '';
  return Promise.all([
    check('Node.js', async () => ({ ok: Number(process.versions.node.split('.')[0]) >= 22, detail: `v${process.versions.node} (needs 22+ for node:sqlite)` })),
    check('git', async () => {
      const o = await sh('git', ['--version']);
      return { ok: /git version/.test(o), detail: first(o) || 'not found on PATH' };
    }),
    check('GitHub CLI login', async () => {
      const o = await sh('gh', ['auth', 'status']);
      return { ok: /Logged in/i.test(o), detail: first(o) || 'gh not found or not logged in (run: gh auth login)' };
    }),
    check('Claude Code login', async () => {
      const o = await sh('claude', ['--version']);
      return { ok: /\d+\.\d+/.test(o), detail: o ? `claude ${first(o)} (agents use this login; no API key needed)` : 'claude CLI not found on PATH' };
    }),
    check('Docker', async () => {
      const o = await sh('docker', ['version', '--format', '{{.Server.Version}}'], undefined, 8_000);
      return { ok: /^\d/.test(first(o)), detail: /^\d/.test(first(o)) ? `server ${first(o)}` : 'Docker not running (only needed for container-based tests)' };
    }),
    check('Playwright browsers', async () => {
      const dirs = [join(process.env.LOCALAPPDATA ?? '', 'ms-playwright'), join(process.env.HOME ?? process.env.USERPROFILE ?? '', '.cache', 'ms-playwright')];
      const found = dirs.flatMap((d) => (existsSync(d) ? readdirSync(d).filter((n) => n.startsWith('chromium')) : []));
      return { ok: found.length > 0, detail: found.length ? found[0]! : 'chromium not installed (npx playwright install chromium); only needed for UI changes' };
    }),
    check('Slack notifications', async () => ({ ok: !!process.env.SLACK_WEBHOOK_URL, detail: process.env.SLACK_WEBHOOK_URL ? 'SLACK_WEBHOOK_URL set' : 'SLACK_WEBHOOK_URL not set (dashboard + console only)' })),
    check('Dashboard token', async () => ({ ok: !!process.env.FACTORY_TOKEN, detail: process.env.FACTORY_TOKEN ? 'FACTORY_TOKEN set; mutations require it' : 'FACTORY_TOKEN not set; anyone on this machine can use the API' })),
  ]);
}