import { getAdapter } from './adapters.js';
import { buildDeps } from './deps.js';
import { TERMINAL_STATES } from './machine.js';
import type { Memory } from './memory.js';
import type { Queue } from './queue.js';
import { advance, type Deps } from './runner.js';
import type { SettingsStore } from './settings.js';
import type { Store } from './store.js';

export interface WorkerStatus {
  enabled: boolean;
  running: boolean;
  active: { itemId: number | null; runId: string } | null;
}

/** What the dashboard API may ask the worker to do. */
export interface Controller {
  wake(): void;
  status(): WorkerStatus;
  resume(runId: string): { ok: boolean; message: string };
  cancel(runId: string): { ok: boolean; message: string };
  requeue(runId: string, guidance: string): { ok: boolean; message: string; queueId?: number };
}

const OPEN_KINDS = ['clarify', 'gate', 'budget'] as const;

/**
 * Takes queued items one at a time and drives them with `advance`. Dependencies are built per run from
 * its persisted options and the current settings, so dashboard changes take effect on the next run.
 */
export class Worker implements Controller {
  private active: { itemId: number | null; runId: string; crashes: number } | null = null;
  private busy = false;
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly o: {
      store: Store;
      queue: Queue;
      memory: Memory;
      settings: SettingsStore;
      log?: (m: string) => void;
      /** Test seam: replaces buildDeps. */
      makeDeps?: (run: NonNullable<ReturnType<Store['getRun']>>) => Deps;
    },
  ) {}

  private log(m: string): void {
    this.o.log?.(`[worker] ${m}`);
  }

  /** Items left 'running' by a previous process have no worker; fail them so the queue can move on. */
  start(intervalMs = 2000): void {
    for (const it of this.o.queue.list().filter((i) => i.status === 'running')) {
      this.o.queue.complete(it.id, it.runId, 'failed');
      this.log(`marked orphaned queue item ${it.id} as failed (resume its run from the dashboard if needed)`);
    }
    this.timer = setInterval(() => void this.tick(), intervalMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }

  wake(): void {
    void this.tick();
  }

  status(): WorkerStatus {
    return {
      enabled: this.o.settings.get().workerEnabled,
      running: this.busy,
      active: this.active ? { itemId: this.active.itemId, runId: this.active.runId } : null,
    };
  }

  resume(runId: string): { ok: boolean; message: string } {
    const run = this.o.store.getRun(runId);
    if (!run) return { ok: false, message: 'no such run' };
    if (TERMINAL_STATES.has(run.state)) return { ok: false, message: `run is already ${run.state}` };
    if (this.active?.runId === runId) {
      this.wake();
      return { ok: true, message: 'run is already active' };
    }
    if (this.active) return { ok: false, message: `run ${this.active.runId} is active; the factory handles one run at a time` };
    this.o.store.setStatus(runId, 'running');
    this.active = { itemId: null, runId, crashes: 0 };
    this.wake();
    return { ok: true, message: 'resuming' };
  }

  cancel(runId: string): { ok: boolean; message: string } {
    const run = this.o.store.getRun(runId);
    if (!run) return { ok: false, message: 'no such run' };
    if (TERMINAL_STATES.has(run.state)) return { ok: false, message: `run is already ${run.state}` };
    this.o.store.requestCancel(runId);
    if (this.active?.runId === runId) {
      // Takes effect at the next stage boundary (a running agent call finishes first).
      this.wake();
      return { ok: true, message: 'cancel requested; it takes effect when the current stage ends' };
    }
    // Not the active run (e.g. left over from a restart): abort it right away, it does no real work.
    void advance(runId, this.depsFor(run)).catch((e) => this.log(`cancel of ${runId} failed: ${(e as Error).message}`));
    return { ok: true, message: 'cancelling' };
  }

  /** Start a fresh run from the same work item plus human guidance (the old run stays as history). */
  requeue(runId: string, guidance: string): { ok: boolean; message: string; queueId?: number } {
    const run = this.o.store.getRun(runId);
    if (!run) return { ok: false, message: 'no such run' };
    const ref = [run.workItem.title, '', run.workItem.description, guidance.trim() ? `\nHuman guidance after an earlier attempt:\n${guidance.trim()}` : ''].join('\n');
    const item = this.o.queue.enqueue({ adapter: 'prompt', ref, target: run.target, options: run.options });
    this.wake();
    return { ok: true, message: 'queued', queueId: item.id };
  }

  private depsFor(run: NonNullable<ReturnType<Store['getRun']>>): Deps {
    return this.o.makeDeps ? this.o.makeDeps(run) : buildDeps(this.o.store, this.o.memory, run.options, this.o.settings.get(), { log: (m) => this.o.log?.(m) });
  }

  async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    const { store, queue } = this.o;
    try {
      if (!this.active) {
        if (!this.o.settings.get().workerEnabled) return;
        const item = queue.next();
        if (!item) return;
        try {
          const workItem = await getAdapter(item.adapter).fetch(item.ref);
          const run = store.createRun(workItem, item.target, item.options);
          queue.attach(item.id, run.id);
          this.active = { itemId: item.id, runId: run.id, crashes: 0 };
          this.log(`item ${item.id} -> run ${run.id}: ${workItem.title}`);
        } catch (e) {
          this.log(`item ${item.id} could not be loaded: ${(e as Error).message}`);
          queue.complete(item.id, null, 'failed');
          return;
        }
      }
      const active = this.active!;
      const run = store.getRun(active.runId)!;
      const blocked = run.status === 'paused' && !run.cancelRequested && OPEN_KINDS.some((k) => store.openQuestion(run.id, k));
      const stopped = run.status === 'stopped' && !run.cancelRequested;
      if (!blocked && !stopped && !TERMINAL_STATES.has(run.state)) {
        try {
          await advance(run.id, this.depsFor(run));
          active.crashes = 0;
        } catch (e) {
          this.log(`run ${run.id} crashed: ${(e as Error).message}`);
          store.addLog(run.id, `crashed: ${(e as Error).message}`);
          if (++active.crashes >= 3) {
            if (active.itemId !== null) queue.complete(active.itemId, run.id, 'failed');
            this.active = null;
            return;
          }
        }
      }
      const after = store.getRun(run.id)!;
      if (TERMINAL_STATES.has(after.state)) {
        if (active.itemId !== null) queue.complete(active.itemId, run.id, after.state === 'merged' || after.state === 'awaiting_human' ? 'done' : 'failed');
        this.log(`run ${run.id} finished: ${after.state}`);
        this.active = null;
      } else if (after.status === 'stopped' && !after.cancelRequested) {
        // --stop-after style stop: release the slot; the run can be resumed from the dashboard.
        if (active.itemId !== null) queue.complete(active.itemId, run.id, 'done');
        this.active = null;
      }
    } finally {
      this.busy = false;
    }
  }
}
