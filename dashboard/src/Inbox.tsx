import { useState } from 'react'
import { api, type InboxItem } from './api'
import { usePoll, when } from './hooks'

export function Inbox({ onChange, onOpen }: { onChange?: () => void; onOpen?: (id: string) => void }) {
  const inbox = usePoll(api.inbox, 3000)
  const items = inbox.data ?? []
  return (
    <section>
      <h2>Approval inbox</h2>
      {inbox.error && <p className="error">{inbox.error}</p>}
      {items.length === 0 && <p className="muted">Nothing waiting for you.</p>}
      {items.map((i) => (
        <Item key={i.kind === 'environment' ? 'env-' + i.runId : i.questionId} item={i} onDone={() => { inbox.reload(); onChange?.() }} onOpen={onOpen} />
      ))}
    </section>
  )
}

function Item({ item, onDone, onOpen }: { item: InboxItem; onDone: () => void; onOpen?: (id: string) => void }) {
  const [err, setErr] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  async function send(answer: string) {
    setBusy(true)
    try {
      await api.answer(item.runId, answer)
      setErr(null)
      onDone()
    } catch (e) {
      setErr((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  if (item.kind === 'environment') {
    return (
      <div className="card">
        <div className="row">
          <span className="pill warn">action needed</span>
          <strong>{item.title}</strong>
          <span className="spacer" />
          <span className="muted small">{when(item.askedAt)} · run {item.runId} · stage {item.state}</span>{onOpen && <button onClick={() => onOpen(item.runId)}>Open run</button>}
        </div>
        <p className="small muted">The {item.state} stage could not run because of the machine, not the code. This did not count as a failed attempt.</p>
        <pre className="question">{item.question}</pre>
        <div className="row">
          <button disabled={busy} className="primary" onClick={async () => { setBusy(true); try { await api.resume(item.runId); setErr(null); onDone() } catch (e) { setErr((e as Error).message) } finally { setBusy(false) } }}>Retry</button>
          <span className="muted small">Fix the problem first (free the port, install the tool), then retry.</span>
        </div>
        {err && <p className="error">{err}</p>}
      </div>
    )
  }

  return (
    <div className="card">
      <div className="row">
        <span className={`pill ${item.kind === 'gate' ? 'warn' : 'run'}`}>{item.kind === 'gate' ? 'plan gate' : item.kind === 'budget' ? 'budget' : 'question'}</span>
        <strong>{item.title}</strong>
        <span className="spacer" />
        <span className="muted small">{when(item.askedAt)} · run {item.runId}</span>{onOpen && <button onClick={() => onOpen(item.runId)}>Open run</button>}
      </div>
      <pre className="question">{item.question}</pre>
      {item.kind !== 'budget' ? (
        <div className="row"><button className="primary" onClick={() => onOpen?.(item.runId)}>Answer in the planning chat →</button><span className="muted small">{item.kind === 'gate' ? 'Review the plan, approve or ask for changes.' : 'The planner has questions, with suggested answers.'}</span></div>
      ) : (
        <div className="row">
          <button disabled={busy} className="primary" onClick={() => send('yes')}>Continue</button>
          <button disabled={busy} className="danger" onClick={() => send('no')}>Stop the run</button>
        </div>
      )}
      {err && <p className="error">{err}</p>}
    </div>
  )
}
