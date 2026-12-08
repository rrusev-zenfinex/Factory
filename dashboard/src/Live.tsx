import { useState } from 'react'
import { api, type RunSummary } from './api'
import { usePoll, usd, when } from './hooks'

const TERMINAL = new Set(['merged', 'awaiting_human', 'escalated', 'failed'])
const STAGES = ['planning', 'awaiting_plan_gate', 'building', 'integration', 'gates', 'pr_open', 'review', 'ui_verify', 'ci_wait', 'merging', 'merged']

export function stateClass(r: Pick<RunSummary, 'state' | 'status'>): string {
  if (r.state === 'merged') return 'ok'
  if (r.state === 'escalated' || r.state === 'failed') return 'bad'
  if (r.state === 'awaiting_human' || r.state === 'awaiting_input' || r.state === 'awaiting_plan_gate' || r.status === 'paused') return 'warn'
  return 'run'
}

export function Live() {
  const runs = usePoll(api.runs, 2000)
  const [open, setOpen] = useState<string | null>(null)
  const queue = usePoll(api.queue, 2000)

  const active = (runs.data ?? []).filter((r) => !TERMINAL.has(r.state))
  const recent = (runs.data ?? []).filter((r) => TERMINAL.has(r.state)).slice(0, 5)
  const queued = (queue.data ?? []).filter((q) => q.status === 'queued' || q.status === 'running')

  return (
    <section>
      <h2>Live runs</h2>
      {runs.error && <p className="error">{runs.error}</p>}
      {active.length === 0 && <p className="muted">No active runs.</p>}
      {active.map((r) => (
        <RunCard key={r.id} run={r} open={open === r.id} onToggle={() => setOpen(open === r.id ? null : r.id)} />
      ))}
      <h3>Queue</h3>
      {queued.length === 0 ? (
        <p className="muted">Nothing queued.</p>
      ) : (
        <ul className="plain">
          {queued.map((q) => (
            <li key={q.id}>
              <span className={`pill ${q.status === 'running' ? 'run' : ''}`}>{q.status}</span> {q.ref.slice(0, 120)} <span className="muted">({q.adapter} → {q.target})</span>
            </li>
          ))}
        </ul>
      )}
      <h3>Recently finished</h3>
      {recent.map((r) => (
        <RunCard key={r.id} run={r} open={open === r.id} onToggle={() => setOpen(open === r.id ? null : r.id)} />
      ))}
    </section>
  )
}

function RunCard({ run, open, onToggle }: { run: RunSummary; open: boolean; onToggle: () => void }) {
  const idx = STAGES.indexOf(run.state)
  return (
    <div className="card">
      <div className="row" onClick={onToggle} style={{ cursor: 'pointer' }}>
        <strong>{run.title}</strong>
        <span className={`pill ${stateClass(run)}`}>{run.state}</span>
        <span className="muted">{run.status}</span>
        <span className="spacer" />
        <span>{usd(run.costUsd)}</span>
      </div>
      <div className="stages" aria-label="stage progress">
        {STAGES.map((s, i) => (
          <span key={s} className={`stage ${i < idx ? 'done' : i === idx ? 'current' : ''}`} title={s} />
        ))}
      </div>
      <div className="muted small">
        loop rounds — {Object.entries(run.counters).map(([k, v]) => `${k}: ${v}`).join(' · ')} · UI {run.uiAffected ? 'affected' : 'not affected'} · run {run.id}
      </div>
      {run.escalationReason && <p className="error">Escalated: {run.escalationReason}</p>}
      {open && <Timeline id={run.id} />}
    </div>
  )
}

function Timeline({ id }: { id: string }) {
  const d = usePoll(() => api.run(id), 2000)
  if (d.error) return <p className="error">{d.error}</p>
  if (!d.data) return <p className="muted">Loading…</p>
  return (
    <div className="timeline">
      {d.data.transitions.map((t, i) => (
        <div key={i} className="small">
          <span className="muted">{when(t.at)}</span> {t.from} <em>—{t.event}→</em> <strong>{t.to}</strong>
        </div>
      ))}
      {d.data.transitions.length === 0 && <p className="muted small">No transitions yet.</p>}
    </div>
  )
}
