// Typed client for the factory's local HTTP API (src/server.ts).
export type Counters = Record<'integration' | 'gates' | 'review' | 'ui' | 'ci', number>;

export interface RunSummary {
  id: string;
  title: string;
  type: string;
  target: string;
  state: string;
  status: string;
  costUsd: number;
  counters: Counters;
  uiAffected: boolean;
  escalationReason: string | null;
  dismissed?: boolean;
  blocked?: string | null;
  createdAt: string;
  updatedAt: string;
}
export interface Transition { from: string; to: string; event: string; at: string }
export interface Message { id: number; role: string; direction: string; content: string; tokensIn: number | null; tokensOut: number | null; costUsd: number | null; at: string }
export interface QuestionMeta { options?: string[]; why?: string; round?: number; understanding?: string; assumption?: string }
export interface Question { id: number; kind: 'clarify' | 'gate' | 'budget' | 'environment'; question: string; answer: string | null; meta: QuestionMeta | null; askedAt: string; answeredAt: string | null }
export interface RunOptions { createPr: boolean; reviewPlan: boolean; stubs: boolean; stopAfter: string | null; budgetUsd: number | null; model: string | null }
export interface PlanView {
  summary: string
  requirements: { id: string; text: string; acceptance: string[] }[]
  tasks: { id: string; service: string; stack: string; description: string; requirements: string[] }[]
  contracts: { service: string; kind: string; path: string; change: string }[]
  dependencies: unknown[]
  uiAffected: boolean
  risk: { level: string; triggers: string[] }
  assumptions: string[]
}
export interface RunDetail {
  run: RunSummary & { workItem: { description: string; title: string; type: string }; options?: RunOptions; ctx: { prRef?: string; blocked?: string } };
  transitions: Transition[];
  messages: Message[];
  plans: { version: number; at: string; plan: PlanView }[];
  questions: Question[];
}
export interface InboxItem { meta: QuestionMeta | null; questionId: number; runId: string; kind: 'clarify' | 'gate' | 'budget' | 'environment'; question: string; askedAt: string; title: string; state: string }
export interface Stats {
  totalCostUsd: number;
  runs: number;
  byState: Record<string, number>;
  loopRounds: Record<string, number>;
  escalations: number;
  perDay: { day: string; costUsd: number; tokensIn: number; tokensOut: number }[];
  perRole: { role: string; costUsd: number; messages: number }[];
}
export interface QueueItem { id: number; adapter: string; ref: string; target: string; options: RunOptions; status: string; runId: string | null; createdAt: string; startedAt: string | null }
export interface Decision { id: number; title: string; rationale: string; runId: string | null; files: string[]; status: 'active' | 'superseded' | 'stale'; source: string; createdAt: string; updatedAt: string }
export interface Convention { id: number; stack: string; rule: string; status: 'proposed' | 'accepted' | 'rejected'; source: string; createdAt: string }
export interface Service { name: string; stack: string; path: string; contract?: { kind: string; path?: string }; dependsOn: string[]; ui: boolean }
export interface Settings {
  targets: { name: string; path: string }[]
  defaults: { createPr: boolean; reviewPlan: boolean; budgetUsd: number }
  caps: Record<'integration' | 'gates' | 'review' | 'ui' | 'ci', number>
  gateRules: { requireHumanFor: string[] }
  models: Partial<Record<string, string>>
  workerEnabled: boolean
}
export interface Skill { role: string; name: string; instructions: string; enabled: boolean }
export interface DoctorCheck { name: string; ok: boolean; detail: string }
export interface TargetCheck { ok: boolean; error?: string; warning?: string | null; services: { name: string; stack: string; ports: number[]; ui: boolean }[] }
export interface WorkerStatus { enabled: boolean; running: boolean; active: { itemId: number | null; runId: string } | null }
export interface LogLine { id: number; at: string; line: string }
export interface SearchHit { kind: string; ref: string; text: string }

const TOKEN_KEY = 'factory-token';
export const getToken = (): string => localStorage.getItem(TOKEN_KEY) ?? '';
export const setToken = (t: string): void => localStorage.setItem(TOKEN_KEY, t);

async function req<T>(method: string, path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  const token = getToken();
  if (token && method !== 'GET') headers['x-factory-token'] = token;
  const res = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const data = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) throw new Error(data.error ?? `${method} ${path} failed (${res.status})`);
  return data as T;
}

export const api = {
  runs: () => req<RunSummary[]>('GET', '/api/runs'),
  run: (id: string) => req<RunDetail>('GET', `/api/runs/${id}`),
  stats: () => req<Stats>('GET', '/api/stats'),
  inbox: () => req<InboxItem[]>('GET', '/api/inbox'),
  answer: (runId: string, answer: string) => req<{ answered: number }>('POST', `/api/runs/${runId}/answer`, { answer }),
  answerQuestion: (id: number, b: { answer?: string; action?: 'approve' | 'reject' | 'revise' }) => req<{ remaining: number }>('POST', `/api/questions/${id}/answer`, b),
  queue: () => req<QueueItem[]>('GET', '/api/queue'),
  enqueue: (i: { adapter: string; ref: string; target: string; options?: Partial<RunOptions> }) => req<QueueItem>('POST', '/api/queue', i),
  cancelQueued: (id: number) => req<unknown>('POST', `/api/queue/${id}/cancel`),
  resume: (id: string) => req<unknown>('POST', `/api/runs/${id}/resume`),
  cancel: (id: string) => req<unknown>('POST', `/api/runs/${id}/cancel`),
  requeue: (id: string, guidance: string) => req<unknown>('POST', `/api/runs/${id}/requeue`, { guidance }),
  merge: (id: string) => req<unknown>('POST', `/api/runs/${id}/merge`),
  dismiss: (id: string) => req<unknown>('POST', `/api/runs/${id}/dismiss`),
  continueReal: (id: string) => req<{ message: string }>('POST', `/api/runs/${id}/continue-real`),
  postmerge: (id: string) => req<unknown>('POST', `/api/runs/${id}/postmerge`),
  log: (id: string, after = 0) => req<LogLine[]>('GET', `/api/runs/${id}/log?after=${after}`),
  diff: (id: string) => req<{ diff: string | null; note?: string }>('GET', `/api/runs/${id}/diff`),
  artifacts: (id: string) => req<string[]>('GET', `/api/runs/${id}/artifacts`),
  settings: () => req<Settings>('GET', '/api/settings'),
  saveSettings: (s: Settings) => req<Settings>('PUT', '/api/settings', s),
  skills: () => req<Skill[]>('GET', '/api/skills'),
  saveSkills: (s: Skill[]) => req<Skill[]>('PUT', '/api/skills', s),
  doctor: () => req<DoctorCheck[]>('GET', '/api/doctor'),
  validateTarget: (path: string) => req<TargetCheck>('POST', '/api/targets/validate', { path }),
  worker: () => req<WorkerStatus>('GET', '/api/worker'),
  setWorker: (enabled: boolean) => req<unknown>('POST', '/api/worker', { enabled }),
  reindex: (target: string) => req<{ services: number; head: string; staled: number }>('POST', '/api/memory/reindex', { target }),
  decisions: () => req<Decision[]>('GET', '/api/memory/decisions'),
  addDecision: (d: { title: string; rationale: string }) => req<Decision>('POST', '/api/memory/decisions', d),
  patchDecision: (id: number, p: Partial<Pick<Decision, 'title' | 'rationale' | 'status'>>) => req<Decision>('PATCH', `/api/memory/decisions/${id}`, p),
  deleteDecision: (id: number) => req<{ deleted: number }>('DELETE', `/api/memory/decisions/${id}`),
  conventions: () => req<Convention[]>('GET', '/api/memory/conventions'),
  addConvention: (c: { stack: string; rule: string }) => req<Convention>('POST', '/api/memory/conventions', c),
  setConvention: (id: number, status: Convention['status']) => req<Convention>('PATCH', `/api/memory/conventions/${id}`, { status }),
  services: () => req<Service[]>('GET', '/api/memory/services'),
  search: (q: string) => req<SearchHit[]>('GET', `/api/memory/search?q=${encodeURIComponent(q)}`),
}
