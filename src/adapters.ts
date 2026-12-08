import { randomUUID } from 'node:crypto';
import type { WorkItem } from './domain.js';

export interface RunEvent {
  type: string;
  message: string;
}

/** Pluggable input source. Jira / GitHub adapters implement the same interface later. */
export interface InputAdapter {
  readonly name: string;
  fetch(ref: string): Promise<WorkItem>;
  /** Optional write-back (status, PR link, escalations). Prompt adapter has none. */
  report?(workItem: WorkItem, event: RunEvent): Promise<void>;
}

export class PromptAdapter implements InputAdapter {
  readonly name = 'prompt';
  async fetch(prompt: string): Promise<WorkItem> {
    const text = prompt.trim();
    if (!text) throw new Error('Prompt is empty');
    const firstLine = text.split(/\r?\n/)[0]!.slice(0, 120);
    return {
      id: `prompt-${randomUUID().slice(0, 8)}`,
      source: this.name,
      type: /\b(bug|fix|broken|error|crash)\b/i.test(text) ? 'bug' : 'feature',
      title: firstLine,
      description: text,
      links: [],
      sourceRef: null,
    };
  }
}

const registry = new Map<string, InputAdapter>();
export function registerAdapter(a: InputAdapter): void {
  registry.set(a.name, a);
}
export function getAdapter(name: string): InputAdapter {
  const a = registry.get(name);
  if (!a) throw new Error(`Unknown input adapter "${name}". Registered: ${[...registry.keys()].join(', ')}`);
  return a;
}
registerAdapter(new PromptAdapter());
