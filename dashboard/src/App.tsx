import { useState } from 'react'
import { api, getToken, setToken } from './api'
import { History } from './History'
import { Inbox } from './Inbox'
import { Live } from './Live'
import { Memory } from './Memory'
import { usePoll } from './hooks'

type Tab = 'live' | 'history' | 'inbox' | 'memory' | 'new'

export default function App() {
  const [tab, setTab] = useState<Tab>('live')
  const inbox = usePoll(api.inbox, 3000)
  const waiting = inbox.data?.length ?? 0
  const [token, setTok] = useState(getToken())

  const tabs: [Tab, string][] = [
    ['live', 'Live'],
    ['history', 'History & cost'],
    ['inbox', waiting ? `Inbox (${waiting})` : 'Inbox'],
    ['memory', 'Memory'],
    ['new', 'New work item'],
  ]

  return (
    <div className="app">
      <header>
        <h1>Software Factory</h1>
        <nav>
          {tabs.map(([k, label]) => (
            <button key={k} className={tab === k ? 'tab active' : 'tab'} onClick={() => setTab(k)}>{label}</button>
          ))}
        </nav>
        <span className="spacer" />
        <input
          className="token"
          type="password"
          placeholder="API token (if set)"
          value={token}
          onChange={(e) => { setTok(e.target.value); setToken(e.target.value) }}
        />
      </header>
      <main>
        {tab === 'live' && <Live />}
        {tab === 'history' && <History />}
        {tab === 'inbox' && <Inbox onChange={inbox.reload} />}
        {tab === 'memory' && <Memory />}
        {tab === 'new' && <NewItem onQueued={() => setTab('live')} />}
      </main>
    </div>
  )
}

function NewItem({ onQueued }: { onQueued: () => void }) {
  const [adapter, setAdapter] = useState('prompt')
  const [ref, setRef] = useState('')
  const [target, setTarget] = useState(localStorage.getItem('factory-target') ?? '')
  const [err, setErr] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setBusy(true)
    try {
      await api.enqueue({ adapter, ref: ref.trim(), target: target.trim() })
      localStorage.setItem('factory-target', target.trim())
      setRef('')
      setErr(null)
      onQueued()
    } catch (x) {
      setErr((x as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <section>
      <h2>New work item</h2>
      <form onSubmit={submit} className="card">
        <label>Source
          <select value={adapter} onChange={(e) => setAdapter(e.target.value)}>
            <option value="prompt">Prompt</option>
            <option value="github">GitHub issue</option>
          </select>
        </label>
        <label>{adapter === 'prompt' ? 'Prompt' : 'Issue reference (owner/repo#123)'}
          <textarea value={ref} onChange={(e) => setRef(e.target.value)} rows={adapter === 'prompt' ? 6 : 1} />
        </label>
        <label>Target repository (local path)
          <input value={target} onChange={(e) => setTarget(e.target.value)} placeholder="D:\FactorySandbox" />
        </label>
        {err && <p className="error">{err}</p>}
        <button className="primary" disabled={busy || !ref.trim() || !target.trim()}>Queue work item</button>
      </form>
    </section>
  )
}
