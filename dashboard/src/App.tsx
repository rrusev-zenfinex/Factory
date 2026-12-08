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

export default function App() {
  const [tab, setTab] = useState<Tab>('live')
  const inbox = usePoll(api.inbox, 3000)
  const waiting = inbox.data?.length ?? 0
  const [token, setTok] = useState(getToken())
  const [runId, setRunId] = useState<string | null>(null)
  const go = (t: Tab) => { setRunId(null); setTab(t) }

  const tabs: [Tab, string][] = [
    ['live', 'Live'],
    ['history', 'History & cost'],
    ['inbox', waiting ? `Inbox (${waiting})` : 'Inbox'],
    ['memory', 'Memory'],
    ['new', 'New work item'],
    ['skills', 'Roles & skills'],
    ['settings', 'Settings'],
  ]

  return (
    <div className="app">
      <header>
        <h1>Software Factory</h1>
        <nav>
          {tabs.map(([k, label]) => (
            <button key={k} className={tab === k ? 'tab active' : 'tab'} onClick={() => go(k)}>{label}</button>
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
        {runId && <RunView id={runId} onBack={() => setRunId(null)} />}
        {!runId && tab === 'live' && <Live onOpen={setRunId} />}
        {!runId && tab === 'history' && <History onOpen={setRunId} />}
        {!runId && tab === 'inbox' && <Inbox onChange={inbox.reload} onOpen={setRunId} />}
        {!runId && tab === 'memory' && <Memory />}
        {!runId && tab === 'new' && <NewItem onQueued={() => go('live')} />}
        {!runId && tab === 'skills' && <Skills />}
        {!runId && tab === 'settings' && <Settings />}
      </main>
    </div>
  )
}
