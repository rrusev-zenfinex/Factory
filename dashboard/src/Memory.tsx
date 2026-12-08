import { useState } from 'react'
import { api, type Decision } from './api'
import { usePoll } from './hooks'

export function Memory() {
  const [q, setQ] = useState('')
  const [hits, setHits] = useState<{ kind: string; ref: string; text: string }[] | null>(null)
  const [err, setErr] = useState<string | null>(null)

  async function search(e: React.FormEvent) {
    e.preventDefault()
    try {
      setHits(q.trim() ? await api.search(q.trim()) : null)
      setErr(null)
    } catch (x) {
      setErr((x as Error).message)
    }
  }

  return (
    <section>
      <h2>Memory</h2>
      <form className="row" onSubmit={search}>
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search decisions, rules and services…" />
        <button>Search</button>
      </form>
      {err && <p className="error">{err}</p>}
      {hits && (
        <div className="card">
          <h4>Search results ({hits.length})</h4>
          {hits.map((h, i) => <div key={i} className="small"><span className="pill">{h.kind}</span> {h.text}</div>)}
          {hits.length === 0 && <p className="muted">No matches.</p>}
        </div>
      )}
      <Decisions />
      <Conventions />
      <Services />
    </section>
  )
}

function Decisions() {
  const list = usePoll(api.decisions, 5000)
  const [editing, setEditing] = useState<number | null>(null)
  const [draft, setDraft] = useState({ title: '', rationale: '' })
  const [err, setErr] = useState<string | null>(null)
  const run = async (fn: () => Promise<unknown>) => {
    try {
      await fn()
      setErr(null)
      list.reload()
    } catch (e) {
      setErr((e as Error).message)
    }
  }

  return (
    <div>
      <h3>Decisions</h3>
      {err && <p className="error">{err}</p>}
      {(list.data ?? []).map((d) => (
        <div key={d.id} className="card">
          {editing === d.id ? (
            <DecisionEditor d={d} onSave={(p) => run(async () => { await api.patchDecision(d.id, p); setEditing(null) })} onCancel={() => setEditing(null)} />
          ) : (
            <>
              <div className="row">
                <strong>{d.title}</strong>
                <span className={`pill ${d.status === 'active' ? 'ok' : d.status === 'stale' ? 'warn' : ''}`}>{d.status}</span>
                <span className="muted small">{d.source}{d.runId ? ` · run ${d.runId}` : ''}</span>
                <span className="spacer" />
                <button onClick={() => setEditing(d.id)}>Edit</button>
                <button className="danger" onClick={() => { if (confirm(`Delete "${d.title}"?`)) void run(() => api.deleteDecision(d.id)) }}>Delete</button>
              </div>
              <p>{d.rationale}</p>
              {d.files.length > 0 && <p className="muted small">files: {d.files.join(', ')}</p>}
            </>
          )}
        </div>
      ))}
      <form className="card" onSubmit={(e) => { e.preventDefault(); void run(async () => { await api.addDecision(draft); setDraft({ title: '', rationale: '' }) }) }}>
        <h4>Add decision</h4>
        <input value={draft.title} onChange={(e) => setDraft({ ...draft, title: e.target.value })} placeholder="Title" />
        <textarea value={draft.rationale} onChange={(e) => setDraft({ ...draft, rationale: e.target.value })} placeholder="Rationale" rows={2} />
        <button disabled={!draft.title.trim() || !draft.rationale.trim()} className="primary">Add</button>
      </form>
    </div>
  )
}

function DecisionEditor({ d, onSave, onCancel }: { d: Decision; onSave: (p: { title: string; rationale: string; status: Decision['status'] }) => void; onCancel: () => void }) {
  const [t, setT] = useState(d.title)
  const [r, setR] = useState(d.rationale)
  const [s, setS] = useState(d.status)
  return (
    <div>
      <input value={t} onChange={(e) => setT(e.target.value)} />
      <textarea value={r} onChange={(e) => setR(e.target.value)} rows={3} />
      <select value={s} onChange={(e) => setS(e.target.value as Decision['status'])}>
        <option value="active">active</option>
        <option value="superseded">superseded</option>
        <option value="stale">stale</option>
      </select>
      <div className="row">
        <button className="primary" onClick={() => onSave({ title: t, rationale: r, status: s })}>Save</button>
        <button onClick={onCancel}>Cancel</button>
      </div>
    </div>
  )
}

function Conventions() {
  const list = usePoll(api.conventions, 5000)
  const [draft, setDraft] = useState({ stack: '', rule: '' })
  const [err, setErr] = useState<string | null>(null)
  const run = async (fn: () => Promise<unknown>) => {
    try {
      await fn()
      setErr(null)
      list.reload()
    } catch (e) {
      setErr((e as Error).message)
    }
  }
  return (
    <div>
      <h3>Per-stack rules</h3>
      <p className="muted small">Reviewer findings are proposed here; a rule only applies once accepted.</p>
      {err && <p className="error">{err}</p>}
      {(list.data ?? []).map((c) => (
        <div key={c.id} className="card row">
          <span className="pill">{c.stack}</span>
          <span>{c.rule}</span>
          <span className="muted small">{c.source}</span>
          <span className="spacer" />
          <span className={`pill ${c.status === 'accepted' ? 'ok' : c.status === 'rejected' ? 'bad' : 'warn'}`}>{c.status}</span>
          {c.status !== 'accepted' && <button onClick={() => void run(() => api.setConvention(c.id, 'accepted'))}>Accept</button>}
          {c.status !== 'rejected' && <button className="danger" onClick={() => void run(() => api.setConvention(c.id, 'rejected'))}>Reject</button>}
        </div>
      ))}
      <form className="card row" onSubmit={(e) => { e.preventDefault(); void run(async () => { await api.addConvention(draft); setDraft({ stack: '', rule: '' }) }) }}>
        <input value={draft.stack} onChange={(e) => setDraft({ ...draft, stack: e.target.value })} placeholder="Stack (dotnet, rust, react, *)" style={{ maxWidth: 220 }} />
        <input value={draft.rule} onChange={(e) => setDraft({ ...draft, rule: e.target.value })} placeholder="Rule" />
        <button disabled={!draft.stack.trim() || !draft.rule.trim()}>Propose</button>
      </form>
    </div>
  )
}

function Services() {
  const list = usePoll(api.services, 10000)
  return (
    <div>
      <h3>Services (indexed from git)</h3>
      <table>
        <thead><tr><th>Name</th><th>Stack</th><th>Path</th><th>Contract</th><th>Depends on</th></tr></thead>
        <tbody>
          {(list.data ?? []).map((s) => (
            <tr key={s.name}><td>{s.name}</td><td>{s.stack}</td><td>{s.path}</td><td>{s.contract?.path ?? s.contract?.kind ?? '—'}</td><td>{s.dependsOn.join(', ') || '—'}</td></tr>
          ))}
        </tbody>
      </table>
      {list.data?.length === 0 && <p className="muted">No services indexed yet; they appear after the first run.</p>}
    </div>
  )
}
