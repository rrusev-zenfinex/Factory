import type { DatabaseSync } from 'node:sqlite';
import { SettingsSchema, defaultSettings, type Settings } from './options.js';

/** Dashboard-editable settings, one JSON document in the factory database. */
export class SettingsStore {
  constructor(private readonly db: DatabaseSync) {
    this.db.exec('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  }

  get(): Settings {
    const r = this.db.prepare("SELECT value FROM settings WHERE key = 'main'").get() as { value: string } | undefined;
    if (!r) return defaultSettings();
    const parsed = SettingsSchema.safeParse(JSON.parse(r.value));
    return parsed.success ? parsed.data : defaultSettings();
  }

  /** Replace settings after validation. Throws a readable error for invalid input. */
  set(next: unknown): Settings {
    const parsed = SettingsSchema.safeParse(next);
    if (!parsed.success) throw new Error(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
    const names = new Set<string>();
    for (const t of parsed.data.targets) {
      if (names.has(t.name)) throw new Error(`duplicate target name "${t.name}"`);
      names.add(t.name);
    }
    this.db
      .prepare("INSERT INTO settings (key, value) VALUES ('main', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(JSON.stringify(parsed.data));
    return parsed.data;
  }

  /** Resolve a target name (or an absolute path that is itself a registered target) to its path. */
  resolveTarget(nameOrPath: string): string | undefined {
    const s = this.get();
    return s.targets.find((t) => t.name === nameOrPath)?.path ?? s.targets.find((t) => t.path === nameOrPath)?.path;
  }
}
