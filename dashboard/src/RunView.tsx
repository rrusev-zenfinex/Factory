import { useEffect, useRef, useState } from 'react'
import { api, getToken, type LogLine, type PlanView } from './api'
import { Chat } from './Chat'
import { DiffView } from './DiffView'
import { Messages } from './MessageView'
import { usePoll, usd, when } from './hooks'

const TERMINAL = new Set(['merged', 'awaiting_human', 'escalated', 'failed'])
type Pane = 'chat' | 'overview' | 'log' | 'messages' | 'diff' | 'screens'
const PLANNING = new Set(['planning', 'awaiting_input', 'awaiting_plan_gate'])

/** Everything about one run: status, controls, plan, timeline, live log, agent messages, diff, screenshots. */
export function RunView({ id, onBack, onApproved }: { id: string; onBack?: () => void; onApproved?: () => void }) {
  const d = usePoll(() => api.run(id), 2000)
  const [pane, setPane] = useState<Pane>('overview')
  const [picked, setPicked] = useState(false)
  // While the run is still being planned, the conversation is the natural place to be (until the user picks a tab).
  const planning = d.data ? PLANNING.has(d.data.run.state) : false
  useEffect(() => { if (d.data && !picked) setPane(planning ? 'chat' : 'overview') }, [d.data !== undefined, planning, picked])
  const [msg, setMsg] = useState<string | null>(null)
  const [guidance, setGuidance] = useState('')

  if (d.error && !d.data) return <p className="error">{d.error}</p>
  if (!d.data) return <p className="muted">Loading…</p>
  const { run, transitions, messages, plans, questions } = d.data
  const terminal = TERMINAL.has(run.state)
  const open = questions.filter((q) => q.answer === null)

  async function act(label: string, fn: () => Promise<unknown>) {
    try {
      await fn()
      setMsg(`${label}: ok`)
      d.reload()
    } catch (e) {
      setMsg(`${label} failed: ${(e as Error).message}`)
    }
  }

  const panes: [Pane, string][] = [['chat', 'Planning chat'], ['overview', 'Overview'], ['log', 'Live log'], ['messages', `Agent messages (${messages.length})`], ['diff', 'Diff'], ['screens', 'Screenshots']]
  return (
    <div className="card">
      <div className="row">
        {onBack && <button onClick={onBack}>← Back</button>}
        <strong>{run.title}</strong>
        <span className={`pill ${run.state === 'merged' ? 'ok' : run.state === 'escalated' || run.state === 'failed' ? 'bad' : run.status === 'paused' ? 'warn' : 'run'}`}>{run.state}</span>
        <span className="muted">{run.status}</span>
        <span className="spacer" />
        <span>{usd(run.costUsd)}</span>
      </div>
      <div className="muted small">
        run {run.id} · {run.target} · created {when(run.createdAt)}
        {run.options && ` · ${run.options.createPr ? 'real PR' : 'dry run'}${run.options.stubs ? ' · stub agents' : ''}${run.options.budgetUsd ? ` · budget $${run.options.budgetUsd}` : ''}${run.options.model ? ` · model ${run.options.model}` : ''}`}
        {run.ctx.prRef && <> · PR {run.ctx.prRef.startsWith('http') ? <a href={run.ctx.prRef} target="_blank" rel="noreferrer">{run.ctx.prRef}</a> : run.ctx.prRef}</>}
      </div>
      {run.escalationReason && <p className="error">Escalated: {run.escalationReason}</p>}
      {run.ctx.blocked && run.status === 'paused' && (
        <div className="card" style={{ borderColor: 'var(--warn, #f0b95a)' }}>
          <strong className="warn-text">Action needed: the {run.state} stage could not run because of the environment</strong>
          <p className="small muted">This is not a code failure and was not counted as a failed attempt. Fix it, then retry.</p>
          <pre className="question">{run.ctx.blocked}</pre>
          <button className="primary" onClick={() => act('Retry', () => api.resume(id))}>Retry</button>
        </div>
      )}
      {open.length > 0 && <p className="warn-text">Waiting for you: {open.length} open question(s). {PLANNING.has(run.state) ? <a href="#" onClick={(e) => { e.preventDefault(); setPicked(true); setPane('chat') }}>Answer in the planning chat</a> : 'Answer in the Inbox.'}</p>}

      <div className="row" style={{ margin: '.5rem 0' }}>
        {!terminal && run.status !== 'running' && <button className="primary" onClick={() => act('Resume', () => api.resume(id))}>{run.ctx.blocked ? 'Retry' : 'Resume'}</button>}
        {run.state === 'awaiting_human' && run.ctx.prRef && <button className="primary" onClick={() => confirm(run.ctx.prRef!.startsWith('http') ? 'Retry merging the PR on GitHub?' : 'Merge the factory branch into the target repo locally (nothing is pushed)?') && act('Merge', () => api.merge(id))}>Merge now</button>}
        {run.options && !run.options.createPr && !['merged', 'escalated', 'failed'].includes(run.state) && run.status !== 'running' && <button className="primary" title="Open a real PR, then review, CI and merge as a normal run" onClick={() => confirm('Continue this dry run as a real run? The branch will be pushed, a real PR opened, then reviewed, checked by CI and merged as usual.') && act('Continue as real run', () => api.continueReal(id))}>Continue as real run</button>}
        {!terminal && <button className="danger" onClick={() => confirm('Cancel this run?') && act('Cancel', () => api.cancel(id))}>Cancel run</button>}
        {run.ctx.prRef?.startsWith('http') && <button onClick={() => act('Post-merge check', () => api.postmerge(id))}>Check CI on merge commit</button>}
        <input placeholder="Guidance for a fresh attempt (optional)" value={guidance} onChange={(e) => setGuidance(e.target.value)} style={{ maxWidth: 360 }} />
        <button onClick={() => act('Re-queue', () => api.requeue(id, guidance))}>Re-queue as new run</button>
      </div>
      {msg && <p className="small muted">{msg}</p>}

      <nav className="subtabs">
        {panes.map(([k, label]) => <button key={k} className={pane === k ? 'tab active' : 'tab'} onClick={() => { setPicked(true); setPane(k) }}>{label}</button>)}
      </nav>
      {pane === 'chat' && <Chat id={id} data={d.data} reload={d.reload} onApproved={onApproved} />}
      {pane === 'overview' && (
        <>
          <div className="muted small">loop rounds — {Object.entries(run.counters).map(([k, v]) => `${k}: ${v}`).join(' · ')} · UI {run.uiAffected ? 'affected' : 'not affected'}</div>
          <h4>Work item</h4>
          <pre>{run.workItem.description}</pre>
          {plans.length > 0 && <PlanCard version={plans[plans.length - 1]!.version} count={plans.length} plan={plans[plans.length - 1]!.plan} open />}
          <h4>Timeline</h4>
          <div className="small">
            {transitions.map((t, i) => <div key={i}><span className="muted">{when(t.at)}</span> {t.from} <em>—{t.event}→</em> <strong>{t.to}</strong></div>)}
            {transitions.length === 0 && <span className="muted">No transitions yet.</span>}
          </div>
          {questions.length > 0 && <h4>Questions & answers</h4>}
          {questions.map((q) => (
            <details key={q.id}>
              <summary>{q.kind} — {q.answer === null ? <span className="warn-text">unanswered</span> : `answered: ${q.answer.slice(0, 60)}`}</summary>
              <pre>{q.question}</pre>
            </details>
          ))}
        </>
      )}
      {pane === 'log' && <Log id={id} live={!terminal} />}
      {pane === 'messages' && <Messages messages={messages} />}
      {pane === 'diff' && <Diff id={id} />}
      {pane === 'screens' && <Screens id={id} />}
    </div>
  )
}

export function PlanCard({ version, count, plan, open }: { version: number; count: number; plan: PlanView; open?: boolean }) {
  return (
    <div>
      <h4>Plan v{version}{count > 1 ? ` (of ${count})` : ''} — risk {plan.risk.level}{plan.risk.triggers.length ? ` (${plan.risk.triggers.join(', ')})` : ''}</h4>
      <p>{plan.summary}</p>
      <ul className="plain small">
        {plan.requirements.map((r) => (
          <li key={r.id}><strong>{r.id}</strong> {r.text}<ul>{r.acceptance.map((a, i) => <li key={i} className="muted">✓ {a}</li>)}</ul></li>
        ))}
      </ul>
      <details open={open}>
        <summary>{plan.tasks.length} task(s), {plan.contracts.length} contract change(s){plan.uiAffected ? ', UI affected' : ''}</summary>
        <ul className="small">
          {plan.tasks.map((t) => <li key={t.id}>{t.id} [{t.service} / {t.stack}] {t.description}</li>)}
          {plan.contracts.map((c, i) => <li key={`c${i}`}>{c.change} {c.kind} contract {c.path}</li>)}
          {plan.assumptions.map((a, i) => <li key={`a${i}`} className="muted">assumption: {a}</li>)}
        </ul>
      </details>
    </div>
  )
}

function Log({ id, live }: { id: string; live: boolean }) {
  const [lines, setLines] = useState<LogLine[]>([])
  const last = useRef(0)
  useEffect(() => {
    let stop = false
    async function pull() {
      try {
        const more = await api.log(id, last.current)
        if (stop || more.length === 0) return
        last.current = more[more.length - 1]!.id
        setLines((l) => [...l, ...more])
      } catch { /* keep what we have */ }
    }
    void pull()
    const t = live ? setInterval(pull, 1500) : undefined
    return () => { stop = true; if (t) clearInterval(t) }
  }, [id, live])
  return <pre>{lines.length ? lines.map((l) => `${new Date(l.at).toLocaleTimeString()}  ${l.line}`).join('\n') : 'No log lines yet.'}</pre>
}

function Diff({ id }: { id: string }) {
  const d = usePoll(() => api.diff(id))
  if (d.error) return <p className="error">{d.error}</p>
  if (!d.data) return <p className="muted">Loading…</p>
  if (d.data.diff === null) return <p className="muted">{d.data.note ?? 'No diff available.'}</p>
  return <DiffView diff={d.data.diff} />
}

function Screens({ id }: { id: string }) {
  const a = usePoll(() => api.artifacts(id))
  if (!a.data) return <p className="muted">Loading…</p>
  if (a.data.length === 0) return <p className="muted">No screenshots for this run (only UI-affecting changes produce them).</p>
  // The token header cannot be sent by <img>; artifacts are GET-only and not mutating, so no token is needed.
  void getToken
  return (
    <div className="shots">
      {a.data.map((f) => (
        <figure key={f}>
          <img src={`/api/runs/${id}/artifacts/${encodeURIComponent(f)}`} alt={f} />
          <figcaption className="small muted">{f}</figcaption>
        </figure>
      ))}
    </div>
  )
}
