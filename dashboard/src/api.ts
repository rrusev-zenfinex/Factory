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
  createdAt: string;
  updatedAt: string;
}
export interface Transition { from: string; to: string; event: string; at: string }
export interface Message { id: number; role: string; direction: string; content: string; tokensIn: number | null; tokensOut: number | null; costUsd: number | null; at: string }
export interface Question { id: number; kind: 'clarify' | 'gate'; question: string; answer: string | null; askedAt: string; answeredAt: string | null }
export interface RunDetail {
  run: RunSummary & { workItem: { description: string } };
  transitions: Transition[];
  messages: Message[];
  plans: { version: number; at: string; plan: { summary: string } }[];
  questions: Question[];
}
export interface InboxItem { questionId: number; runId: string; kind: 'clarify' | 'gate'; question: string; askedAt: string; title: string; state: string }
export interface Stats {
  totalCostUsd: number;
  runs: number;
  byState: Record<string, number>;
  loopRounds: Record<string, number>;
  escalations: number;
  perDay: { day: string; costUsd: number; tokensIn: number; tokensOut: number }[];
  perRole: { role: string; costUsd: number; messages: number }[];
}
export interface QueueItem { id: number; adapter: string; ref: string; target: string; status: string; runId: string | null; createdAt: string; startedAt: string | null }
export interface Decision { id: number; title: string; rationale: string; runId: string | null; files: string[]; status: 'active' | 'superseded' | 'stale'; source: string; createdAt: string; updatedAt: string }
export interface Convention { id: number; stack: string; rule: string; status: 'proposed' | 'accepted' | 'rejected'; source: string; createdAt: string }
export interface Service { name: string; stack: string; path: string; contract?: { kind: string; path?: string }; dependsOn: string[]; ui: boolean }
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
  queue: () => req<QueueItem[]>('GET', '/api/queue'),
  enqueue: (i: { adapter: string; ref: string; target: string }) => req<QueueItem>('POST', '/api/queue', i),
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
