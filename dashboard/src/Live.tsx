import { useState } from 'react'
import { api, type RunSummary } from './api'
import { NewItem } from './NewItem'
import { usePoll, usd } from './hooks'

const TERMINAL = new Set(['merged', 'awaiting_human', 'escalated', 'failed'])
const STAGES = ['planning', 'awaiting_plan_gate', 'building', 'integration', 'gates', 'pr_open', 'review', 'ui_verify', 'ci_wait', 'merging', 'merged']

export function stateClass(r: Pick<RunSummary, 'state' | 'status'>): string {
  if (r.state === 'merged') return 'ok'
  if (r.state === 'escalated' || r.state === 'failed') return 'bad'
  if (r.state === 'awaiting_human' || r.state === 'awaiting_input' || r.state === 'awaiting_plan_gate' || r.status === 'paused') return 'warn'
  return 'run'
}

export function Live({ onOpen }: { onOpen: (id: string) => void }) {
  const [creating, setCreating] = useState(false)
  const runs = usePoll(api.runs, 2000)
  const queue = usePoll(api.queue, 2000)

  const active = (runs.data ?? []).filter((r) => !TERMINAL.has(r.state))
  const recent = (runs.data ?? []).filter((r) => TERMINAL.has(r.state) && !r.dismissed).slice(0, 10)
  const remove = async (ids: string[]) => { await Promise.all(ids.map((id) => api.dismiss(id))); runs.reload() }
  const queued = (queue.data ?? []).filter((q) => q.status === 'queued' || q.status === 'running')

  return (
    <section>
      <div className="row"><h2>Live runs</h2><span className="spacer" /><button className="primary" onClick={() => setCreating(true)}>+ New work item</button></div>
      {creating && <NewItem onClose={() => setCreating(false)} onOpenRun={onOpen} onQueued={() => { runs.reload(); queue.reload() }} />}
      {runs.error && <p className="error">{runs.error}</p>}
      {active.length === 0 && <p className="muted">No active runs.</p>}
      {active.map((r) => (
        <RunCard key={r.id} run={r} onOpen={() => onOpen(r.id)} />
      ))}
      <h3>Queue</h3>
      {queued.length === 0 ? (
        <p className="muted">Nothing queued.</p>
      ) : (
        <ul className="plain">
          {queued.map((q) => (
            <li key={q.id}>
              <span className={`pill ${q.status === 'running' ? 'run' : ''}`}>{q.status}</span> {q.ref.slice(0, 120)} <span className="muted">({q.adapter} → {q.target})</span>{q.runId && <> <button onClick={() => onOpen(q.runId!)}>open run</button></>}{q.status === 'queued' && <> <button className="danger" onClick={async () => { await api.cancelQueued(q.id); queue.reload() }}>Cancel</button></>}
            </li>
          ))}
        </ul>
      )}
      <div className="row"><h3>Recently finished</h3><span className="spacer" />{recent.length > 1 && <button onClick={() => remove(recent.map((r) => r.id))}>Clear all</button>}</div>
      {recent.length === 0 && <p className="muted">Nothing finished yet.</p>}
      {recent.map((r) => (
        <RunCard key={r.id} run={r} onOpen={() => onOpen(r.id)} onRemove={() => remove([r.id])} />
      ))}
    </section>
  )
}

function RunCard({ run, onOpen, onRemove }: { run: RunSummary; onOpen: () => void; onRemove?: () => void }) {
  const idx = STAGES.indexOf(run.state)
  return (
    <div className="card">
      <div className="row" onClick={onOpen} style={{ cursor: 'pointer' }}>
        <strong>{run.title}</strong>
        <span className={`pill ${stateClass(run)}`}>{run.state}</span>
        <span className="muted">{run.status}</span>
        <span className="spacer" />
        <span>{usd(run.costUsd)}</span>
        {onRemove && <button title="Remove from Live (stays in History)" onClick={(e) => { e.stopPropagation(); onRemove() }}>Remove</button>}
      </div>
      <div className="stages" aria-label="stage progress">
        {STAGES.map((s, i) => (
          <span key={s} className={`stage ${i < idx ? 'done' : i === idx ? 'current' : ''}`} title={s} />
        ))}
      </div>
      <div className="muted small">
        loop rounds — {Object.entries(run.counters).map(([k, v]) => `${k}: ${v}`).join(' · ')} · UI {run.uiAffected ? 'affected' : 'not affected'} · run {run.id}
      </div>
      {run.blocked && run.status === 'paused' && <p className="warn-text">Action needed: {run.blocked.split('\n')[0]} <span className="muted small">(open the run and click Retry)</span></p>}
      {run.escalationReason && <p className="error">Escalated: {run.escalationReason}</p>}
    </div>
  )
}
