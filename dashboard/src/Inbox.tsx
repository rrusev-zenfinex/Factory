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
        <Item key={i.questionId} item={i} onDone={() => { inbox.reload(); onChange?.() }} onOpen={onOpen} />
      ))}
    </section>
  )
}

function Item({ item, onDone, onOpen }: { item: InboxItem; onDone: () => void; onOpen?: (id: string) => void }) {
  const [text, setText] = useState('')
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

  return (
    <div className="card">
      <div className="row">
        <span className={`pill ${item.kind === 'gate' ? 'warn' : 'run'}`}>{item.kind === 'gate' ? 'plan gate' : item.kind === 'budget' ? 'budget' : 'question'}</span>
        <strong>{item.title}</strong>
        <span className="spacer" />
        <span className="muted small">{when(item.askedAt)} · run {item.runId}</span>{onOpen && <button onClick={() => onOpen(item.runId)}>Open run</button>}
      </div>
      <pre className="question">{item.question}</pre>
      {item.kind === 'gate' ? (
        <div className="row">
          <button disabled={busy} className="primary" onClick={() => send('yes')}>Approve</button>
          <button disabled={busy} className="danger" onClick={() => send('no')}>Reject</button>
        </div>
      ) : (
        <form className="row" onSubmit={(e) => { e.preventDefault(); if (text.trim()) void send(text.trim()) }}>
          <textarea value={text} onChange={(e) => setText(e.target.value)} placeholder="Your answer…" rows={3} />
          <button disabled={busy || !text.trim()} className="primary">Send answer</button>
        </form>
      )}
      {err && <p className="error">{err}</p>}
    </div>
  )
}
