import type { Plan } from './domain.js';

export function renderPlan(p: Plan): string {
  const L: string[] = [];
  L.push(`# Plan v${p.planVersion}: ${p.summary}`, '');
  L.push('## Requirements');
  for (const r of p.requirements) {
    L.push(`- **${r.id}** ${r.text}`);
    for (const a of r.acceptance) L.push(`  - [ ] ${a}`);
  }
  L.push('', '## Tasks');
  for (const t of p.tasks) L.push(`- **${t.id}** (${t.service}, ${t.stack}) ${t.description} — covers ${t.requirements.join(', ') || 'n/a'}`);
  if (p.contracts.length) {
    L.push('', '## Contracts');
    for (const c of p.contracts) {
      L.push(`### ${c.service}: ${c.kind} \`${c.path}\` (${c.change})`);
      for (const e of c.endpoints)
        L.push(`- \`${e.method} ${e.path}\` — ${e.summary}. Request: ${e.request}. Response: ${e.response}. Errors: ${e.errors.join('; ') || 'none'}. Auth: ${e.auth}`);
    }
  }
  L.push('', `UI affected: ${p.uiAffected ? 'yes' : 'no'}`, `Risk: ${p.risk.level} ${p.risk.triggers.length ? `(${p.risk.triggers.join(', ')})` : ''}`);
  if (p.assumptions.length) L.push('', '## Assumptions', ...p.assumptions.map((a) => `- ${a}`));
  if (p.decisions.length) L.push('', '## Decisions', ...p.decisions.map((d) => `- **${d.title}**: ${d.rationale}`));
  return L.join('\n') + '\n';
}
