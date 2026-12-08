export interface Notice {
  runId: string;
  kind: 'input_needed' | 'escalated' | 'awaiting_human' | 'merged' | 'failed' | 'budget';
  title: string;
  text: string;
}

export interface Notifier {
  notify(n: Notice): Promise<void>;
}

export class ConsoleNotifier implements Notifier {
  constructor(private readonly out: (s: string) => void = (s) => console.error(s)) {}
  async notify(n: Notice): Promise<void> {
    this.out(`[notify:${n.kind}] run ${n.runId}: ${n.title}\n${n.text}`);
  }
}

/** Slack incoming webhook. Used only when SLACK_WEBHOOK_URL is set. */
export class SlackWebhookNotifier implements Notifier {
  constructor(private readonly url: string, private readonly fetchFn: typeof fetch = fetch) {}
  async notify(n: Notice): Promise<void> {
    const res = await this.fetchFn(this.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: `*[factory] ${n.title}* (run \`${n.runId}\`, ${n.kind})\n${n.text.slice(0, 2500)}` }),
    });
    if (!res.ok) throw new Error(`Slack webhook responded ${res.status}`);
  }
}

/** Fan-out that never lets one failing channel stop a run. */
export class CompositeNotifier implements Notifier {
  constructor(private readonly all: Notifier[], private readonly onError: (e: Error) => void = () => {}) {}
  async notify(n: Notice): Promise<void> {
    await Promise.all(this.all.map((x) => x.notify(n).catch((e) => this.onError(e as Error))));
  }
}

export function notifierFromEnv(env = process.env): Notifier {
  const all: Notifier[] = [new ConsoleNotifier()];
  if (env.SLACK_WEBHOOK_URL) all.push(new SlackWebhookNotifier(env.SLACK_WEBHOOK_URL));
  return new CompositeNotifier(all, (e) => console.error(`notify failed: ${e.message}`));
}
