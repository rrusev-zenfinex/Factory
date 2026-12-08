import { useState } from 'react'
import type { Message } from './api'
import { usd, when } from './hooks'

type J = unknown

const PILL_KEYS = new Set(['severity', 'cause', 'kind', 'verdict', 'type', 'status', 'priority', 'side'])
const HEADLINE_KEYS = ['summary', 'understanding', 'title', 'question', 'reason', 'text']
const SEVERITY: Record<string, string> = { blocker: 'bad', critical: 'bad', major: 'warn', high: 'bad', medium: 'warn', minor: 'run', low: 'run', nit: 'run', info: 'run', implementation: 'warn', plan: 'bad', test: 'run' }

const humanize = (k: string) => {
  const s = k.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').trim()
  return s.charAt(0).toUpperCase() + s.slice(1)
}
const isObj = (v: J): v is Record<string, J> => typeof v === 'object' && v !== null && !Array.isArray(v)
const isPrim = (v: J) => v === null || typeof v !== 'object'

/** Parse a message body as JSON when it is JSON (objects/arrays only); otherwise return undefined. */
function parse(content: string): J | undefined {
  const t = content.trim()
  if (!(t.startsWith('{') || t.startsWith('['))) return undefined
  try { return JSON.parse(t) } catch { return undefined }
}

function headline(v: J): string | undefined {
  if (isObj(v)) {
    for (const k of HEADLINE_KEYS) if (typeof v[k] === 'string' && v[k]) return String(v[k])
    const kind = typeof v.kind === 'string' ? v.kind : undefined
    if (kind) return kind
    const first = Object.entries(v).find(([, x]) => typeof x === 'string')
    return first ? `${humanize(first[0])}: ${first[1]}` : undefined
  }
  if (Array.isArray(v)) return `${v.length} item${v.length === 1 ? '' : 's'}`
  return undefined
}

function Prim({ k, v }: { k?: string; v: J }) {
  if (v === null || v === undefined) return <span className="muted">—</span>
  if (typeof v === 'boolean') return <span className={`pill ${v ? 'ok' : 'bad'}`}>{v ? 'yes' : 'no'}</span>
  if (typeof v === 'number') return <code>{v}</code>
  const s = String(v)
  if (s === '') return <span className="muted">(empty)</span>
  if (k && PILL_KEYS.has(k) && s.length <= 32 && !/\s{2,}/.test(s)) return <span className={`pill ${SEVERITY[s.toLowerCase()] ?? 'run'}`}>{s}</span>
  if (/^[\w./\\@:-]+$/.test(s) && s.length <= 80 && /[./\\]/.test(s)) return <code>{s}</code>
  return <span className="mv-text">{s}</span>
}

function Node({ k, v, depth }: { k?: string; v: J; depth: number }) {
  if (isPrim(v)) return <Prim k={k} v={v} />
  if (Array.isArray(v)) {
    if (v.length === 0) return <span className="muted">none</span>
    if (v.every(isPrim)) return <ul className="mv-list">{v.map((x, i) => <li key={i}><Prim v={x} /></li>)}</ul>
    return (
      <div className="mv-items">
        {v.map((x, i) => (
          <div className="mv-item" key={i}>
            <span className="mv-idx">{i + 1}</span>
            <div className="mv-item-body"><Node v={x} depth={depth + 1} /></div>
          </div>
        ))}
      </div>
    )
  }
  const entries = Object.entries(v as Record<string, J>)
  if (entries.length === 0) return <span className="muted">empty</span>
  // Short scalar fields (pills, numbers, booleans) go on one line at the top; everything else is a labelled row.
  const chips = entries.filter(([key, x]) => isPrim(x) && (typeof x !== 'string' || (PILL_KEYS.has(key) && x.length <= 32)) )
  const rows = entries.filter((e) => !chips.includes(e))
  return (
    <div className="mv-obj">
      {chips.length > 0 && (
        <div className="mv-chips">
          {chips.map(([key, x]) => <span key={key} className="mv-chip"><span className="muted">{humanize(key)}</span> <Prim k={key} v={x} /></span>)}
        </div>
      )}
      {rows.length > 0 && (
        <dl className="mv-dl">
          {rows.map(([key, x]) => (
            <div key={key} className="mv-row">
              <dt>{humanize(key)}</dt>
              <dd><Node k={key} v={x} depth={depth + 1} /></dd>
            </div>
          ))}
        </dl>
      )}
    </div>
  )
}

export function MessageCard({ m, defaultOpen }: { m: Message; defaultOpen?: boolean }) {
  const parsed = parse(m.content)
  const [raw, setRaw] = useState(false)
  const head = parsed !== undefined ? headline(parsed) : m.content.split('\n').find((l) => l.trim())
  return (
    <details className={`mv ${m.direction}`} open={defaultOpen}>
      <summary>
        <span className={`mv-role r-${m.role.replace(/[^a-z0-9]/gi, '')}`}>{m.role}</span>
        <span className="muted small">{m.direction === 'in' ? '→ prompt' : '← reply'}</span>
        {head && <span className="mv-head">{head.slice(0, 140)}</span>}
        <span className="spacer" />
        {m.costUsd ? <span className="small">{usd(m.costUsd)}</span> : null}
        <span className="muted small">{when(m.at)}</span>
      </summary>
      <div className="mv-body">
        {parsed !== undefined && (
          <div className="mv-tabs">
            <button type="button" className={!raw ? 'tab active' : 'tab'} onClick={() => setRaw(false)}>Visual</button>
            <button type="button" className={raw ? 'tab active' : 'tab'} onClick={() => setRaw(true)}>Raw JSON</button>
          </div>
        )}
        {parsed !== undefined && !raw && <Node v={parsed} depth={0} />}
        {parsed !== undefined && raw && <pre>{JSON.stringify(parsed, null, 2)}</pre>}
        {parsed === undefined && <pre className="mv-plain">{m.content}</pre>}
      </div>
    </details>
  )
}

export function Messages({ messages }: { messages: Message[] }) {
  const [openAll, setOpenAll] = useState<boolean | undefined>(undefined)
  const [gen, setGen] = useState(0)
  if (messages.length === 0) return <p className="muted">No agent messages yet.</p>
  return (
    <div>
      <div className="row" style={{ margin: '.3rem 0 .6rem' }}>
        <span className="muted small">{messages.length} messages</span>
        <span className="spacer" />
        <button type="button" onClick={() => { setOpenAll(true); setGen((g) => g + 1) }}>Expand all</button>
        <button type="button" onClick={() => { setOpenAll(false); setGen((g) => g + 1) }}>Collapse all</button>
      </div>
      {messages.map((m) => <MessageCard key={`${m.id}-${gen}`} m={m} defaultOpen={openAll} />)}
    </div>
  )
}
