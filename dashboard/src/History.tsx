import { useState } from 'react'
import { api } from './api'
import { usePoll, usd, when } from './hooks'
import { stateClass } from './Live'

export function History() {
  const runs = usePoll(api.runs, 5000)
  const stats = usePoll(api.stats, 5000)
  const [open, setOpen] = useState<string | null>(null)
  const s = stats.data

  return (
    <section>
      <h2>History &amp; cost</h2>
      {(runs.error || stats.error) && <p className="error">{runs.error ?? stats.error}</p>}
      {s && (
        <div className="tiles">
          <Tile label="Total cost" value={usd(s.totalCostUsd)} />
          <Tile label="Runs" value={String(s.runs)} />
          <Tile label="Escalations" value={String(s.escalations)} />
          <Tile label="Loop rounds" value={Object.entries(s.loopRounds).map(([k, v]) => `${k} ${v}`).join(' · ') || '—'} />
        </div>
      )}
      <div className="cols">
        <div>
          <h3>Cost per day</h3>
          <table>
            <thead><tr><th>Day</th><th>Cost</th><th>Tokens in</th><th>Tokens out</th></tr></thead>
            <tbody>
              {(s?.perDay ?? []).map((d) => (
                <tr key={d.day}><td>{d.day}</td><td>{usd(d.costUsd)}</td><td>{d.tokensIn}</td><td>{d.tokensOut}</td></tr>
              ))}
            </tbody>
          </table>
        </div>
        <div>
          <h3>Cost per agent role</h3>
          <table>
            <thead><tr><th>Role</th><th>Cost</th><th>Messages</th></tr></thead>
            <tbody>
              {(s?.perRole ?? []).map((r) => (
                <tr key={r.role}><td>{r.role}</td><td>{usd(r.costUsd)}</td><td>{r.messages}</td></tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
      <h3>All runs</h3>
      <table>
        <thead><tr><th>Started</th><th>Work item</th><th>State</th><th>Cost</th><th /></tr></thead>
        <tbody>
          {(runs.data ?? []).map((r) => (
            <FragmentRow key={r.id} open={open === r.id} onToggle={() => setOpen(open === r.id ? null : r.id)} id={r.id}
              cells={[when(r.createdAt), r.title, <span key="s" className={`pill ${stateClass(r)}`}>{r.state}</span>, usd(r.costUsd)]} />
          ))}
        </tbody>
      </table>
    </section>
  )
}

function Tile({ label, value }: { label: string; value: string }) {
  return (
    <div className="tile">
      <div className="muted small">{label}</div>
      <div className="big">{value}</div>
    </div>
  )
}

function FragmentRow({ cells, open, onToggle, id }: { cells: React.ReactNode[]; open: boolean; onToggle: () => void; id: string }) {
  return (
    <>
      <tr>
        {cells.map((c, i) => <td key={i}>{c}</td>)}
        <td><button onClick={onToggle}>{open ? 'Hide' : 'Details'}</button></td>
      </tr>
      {open && (
        <tr>
          <td colSpan={cells.length + 1}><Detail id={id} /></td>
        </tr>
      )}
    </>
  )
}

function Detail({ id }: { id: string }) {
  const d = usePoll(() => api.run(id))
  if (d.error) return <p className="error">{d.error}</p>
  if (!d.data) return <p className="muted">Loading…</p>
  const { run, transitions, messages, plans } = d.data
  return (
    <div className="detail">
      <p className="small muted">Run {run.id} · {run.target}</p>
      {run.escalationReason && <p className="error">{run.escalationReason}</p>}
      {plans.length > 0 && <p><strong>Plan v{plans[plans.length - 1]!.version}:</strong> {plans[plans.length - 1]!.plan.summary}</p>}
      <div className="small">
        {transitions.map((t, i) => <div key={i}><span className="muted">{when(t.at)}</span> {t.from} → {t.to} <em>({t.event})</em></div>)}
      </div>
      <h4>Agent messages</h4>
      {messages.map((m) => (
        <details key={m.id}>
          <summary>{m.role} {m.direction} {m.costUsd ? `· ${usd(m.costUsd)}` : ''} <span className="muted small">{when(m.at)}</span></summary>
          <pre>{m.content}</pre>
        </details>
      ))}
    </div>
  )
}
