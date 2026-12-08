import { useState } from 'react'
import { api, getToken, setToken } from './api'
import { History } from './History'
import { Inbox } from './Inbox'
import { Live } from './Live'
import { Memory } from './Memory'
import { NewItem } from './NewItem'
import { RunView } from './RunView'
import { Settings } from './Settings'
import { Skills } from './Skills'
import { usePoll } from './hooks'

type Tab = 'live' | 'history' | 'inbox' | 'memory' | 'new' | 'skills' | 'settings'

const ICONS: Record<Tab, string> = {
  live: 'M3 12h4l3-8 4 16 3-8h4',
  history: 'M4 19V9m6 10V5m6 14v-7m4 7H2',
  inbox: 'M3 13l3-8h12l3 8v6H3v-6zm0 0h5l1 3h6l1-3h5',
  memory: 'M12 3c4.4 0 8 1.3 8 3s-3.6 3-8 3-8-1.3-8-3 3.6-3 8-3zm8 3v6c0 1.7-3.6 3-8 3s-8-1.3-8-3V6m16 6v6c0 1.7-3.6 3-8 3s-8-1.3-8-3v-6',
  new: 'M12 5v14M5 12h14',
  skills: 'M12 3l2.5 6 6.5.5-5 4.3 1.6 6.4L12 16.8 6.4 20.2 8 13.8 3 9.5 9.5 9z',
  settings: 'M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12M20 18h0M14 4v4M8 10v4M16 16v4',
}

export default function App() {
  const [tab, setTab] = useState<Tab>('live')
  const inbox = usePoll(api.inbox, 3000)
  const worker = usePoll(api.worker, 3000)
  const waiting = inbox.data?.length ?? 0
  const [token, setTok] = useState(getToken())
  const [runId, setRunId] = useState<string | null>(null)
  const go = (t: Tab) => { setRunId(null); setTab(t) }

  const nav: [Tab, string][] = [
    ['live', 'Live'], ['history', 'History & cost'], ['inbox', 'Inbox'], ['memory', 'Memory'],
    ['new', 'New work item'], ['skills', 'Roles & skills'], ['settings', 'Settings'],
  ]
  const title = runId ? 'Run' : nav.find(([k]) => k === tab)![1]
  const w = worker.data
  const busy = !!w?.active

  return (
    <div className="shell">
      <aside className="rail">
        <div className="brand">
          <span className="mark" aria-hidden><i /><i /><i /></span>
          <span><strong>Factory</strong><small>autonomous delivery</small></span>
        </div>
        <nav>
          {nav.map(([k, label]) => (
            <button key={k} className={!runId && tab === k ? 'nav active' : 'nav'} onClick={() => go(k)}>
              <svg viewBox="0 0 24 24" aria-hidden><path d={ICONS[k]} /></svg>
              <span>{label}</span>
              {k === 'inbox' && waiting > 0 && <b className="badge">{waiting}</b>}
            </button>
          ))}
        </nav>
        <div className="rail-foot">
          <div className={`worker ${!w ? 'off' : !w.enabled ? 'paused' : busy ? 'busy' : 'idle'}`}>
            <span className="dot" />
            <span>{!w ? 'offline' : !w.enabled ? 'queue paused' : busy ? `working · ${w.active!.runId.slice(0, 8)}` : 'idle · ready'}</span>
          </div>
          <input className="token" type="password" placeholder="API token (if set)" value={token}
            onChange={(e) => { setTok(e.target.value); setToken(e.target.value) }} />
        </div>
      </aside>
      <div className="stage-area">
        <header className="topbar">
          <h1>{title}</h1>
          <span className="spacer" />
          {waiting > 0 && <button className="attn" onClick={() => go('inbox')}>{waiting} waiting for you →</button>}
        </header>
        <main>
          {runId && <RunView id={runId} onBack={() => setRunId(null)} />}
          {!runId && tab === 'live' && <Live onOpen={setRunId} />}
          {!runId && tab === 'history' && <History onOpen={setRunId} />}
          {!runId && tab === 'inbox' && <Inbox onChange={inbox.reload} onOpen={setRunId} />}
          {!runId && tab === 'memory' && <Memory />}
          {!runId && tab === 'new' && <NewItem onQueued={() => go('live')} onOpenRun={setRunId} />}
          {!runId && tab === 'skills' && <Skills />}
          {!runId && tab === 'settings' && <Settings />}
        </main>
      </div>
    </div>
  )
}