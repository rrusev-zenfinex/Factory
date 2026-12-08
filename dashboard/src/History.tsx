import { api } from './api'
import { usePoll, usd, when } from './hooks'
import { stateClass } from './Live'

export function History({ onOpen }: { onOpen: (id: string) => void }) {
  const runs = usePoll(api.runs, 5000)
  const stats = usePoll(api.stats, 5000)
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
          <Tile label="Loop rounds" small value={Object.entries(s.loopRounds).map(([k, v]) => `${k} ${v}`).join(' · ') || '—'} />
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
            <FragmentRow key={r.id} onToggle={() => onOpen(r.id)}
              cells={[when(r.createdAt), r.title, <span key="s" className={`pill ${stateClass(r)}`}>{r.state}</span>, usd(r.costUsd)]} />
          ))}
        </tbody>
      </table>
    </section>
  )
}

function Tile({ label, value, small }: { label: string; value: string; small?: boolean }) {
  return (
    <div className="tile">
      <div className="muted small">{label}</div>
      <div className={small ? 'big sm' : 'big'}>{value}</div>
    </div>
  )
}

function FragmentRow({ cells, onToggle }: { cells: React.ReactNode[]; onToggle: () => void }) {
  return (
    <tr>
      {cells.map((c, i) => <td key={i}>{c}</td>)}
      <td><button onClick={onToggle}>Open</button></td>
    </tr>
  )
}
