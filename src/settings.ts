import type { DatabaseSync } from 'node:sqlite';
import { SettingsSchema, SkillListSchema, defaultSettings, type Settings, type Skill } from './options.js';

/** Dashboard-editable settings, one JSON document in the factory database. */
export class SettingsStore {
  constructor(private readonly db: DatabaseSync) {
    this.db.exec('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    this.db.exec('CREATE TABLE IF NOT EXISTS skills (id INTEGER PRIMARY KEY AUTOINCREMENT, role TEXT NOT NULL, name TEXT NOT NULL, instructions TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1)');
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

  skills(): Skill[] {
    return (this.db.prepare('SELECT role, name, instructions, enabled FROM skills ORDER BY id').all() as Record<string, unknown>[]).map((r) => ({
      role: r.role as Skill['role'],
      name: r.name as string,
      instructions: r.instructions as string,
      enabled: r.enabled === 1,
    }));
  }

  /** Replace the whole skill list (the Skills page edits it as one document). */
  setSkills(next: unknown): Skill[] {
    const parsed = SkillListSchema.safeParse(next);
    if (!parsed.success) throw new Error(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
    this.db.exec('BEGIN');
    try {
      this.db.exec('DELETE FROM skills');
      const ins = this.db.prepare('INSERT INTO skills (role, name, instructions, enabled) VALUES (?,?,?,?)');
      for (const s of parsed.data) ins.run(s.role, s.name, s.instructions, s.enabled ? 1 : 0);
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
    return this.skills();
  }

  /** Prompt text for one role: its enabled skills, or '' when there are none. */
  promptFor(role: string): string {
    const mine = this.skills().filter((s) => s.enabled && s.role === role);
    return mine.length ? `\n\n# Skills you must apply\n${mine.map((s) => `## ${s.name}\n${s.instructions}`).join('\n\n')}` : '';
  }}
