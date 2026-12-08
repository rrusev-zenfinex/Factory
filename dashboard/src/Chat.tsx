import { useEffect, useState } from 'react'
import { api, type LogLine, type Question, type RunDetail } from './api'
import { PlanCard } from './RunView'

/** The planning conversation: your request, the planner's questions (with suggested answers), your answers, and the plan to review. */
export function Chat({ id, data, reload }: { id: string; data: RunDetail; reload: () => void }) {
  const { run, questions, plans, transitions } = data
  const clarify = questions.filter((q) => q.kind === 'clarify')
  const gate = questions.filter((q) => q.kind === 'gate')
  const openClarify = clarify.filter((q) => q.answer === null)
  const openGate = gate.find((q) => q.answer === null)
  const thinking = run.state === 'planning' && run.status === 'running'
  const latest = plans[plans.length - 1]

  // Group planner questions by round so each batch reads as one planner turn.
  const rounds = new Map<number, Question[]>()
  for (const q of clarify) {
    if ((q.meta?.round ?? 0) === 0) continue
    rounds.set(q.meta!.round!, [...(rounds.get(q.meta!.round!) ?? []), q])
  }
  const feedback = clarify.filter((q) => (q.meta?.round ?? 0) === 0)
  const started = transitions.length === 0 && clarify.length === 0

  return (
    <div className="chat">
      <Bubble who="you" label="Your request">
        {run.workItem.description.trim().startsWith(run.workItem.title.trim()) ? null : <strong>{run.workItem.title}</strong>}
        <div className="pre-wrap">{run.workItem.description}</div>
      </Bubble>

      {[...rounds.entries()].map(([round, qs]) => (
        <div key={round}>
          <Bubble who="planner" label={`Planner · round ${round}`}>
            {qs[0]?.meta?.understanding && <p className="understanding">{qs[0].meta.understanding}</p>}
            {qs.map((q) => <QuestionBlock key={q.id} q={q} />)}
          </Bubble>
          {qs.some((q) => q.answer !== null) && (
            <Bubble who="you" label="Your answers">
              {qs.filter((q) => q.answer !== null).map((q) => <div key={q.id} className="answer"><span className="muted small">{q.question}</span><br />{q.answer}</div>)}
            </Bubble>
          )}
        </div>
      ))}

      {openClarify.length > 0 && <Answers questions={openClarify} onDone={reload} />}

      {plans.map((p, i) => {
        const fb = feedback[i - 1] // feedback that produced this version
        return (
          <div key={p.version}>
            {fb && <Bubble who="you" label={`Changes requested to plan v${p.version - 1}`}><div className="pre-wrap">{fb.answer}</div></Bubble>}
            <Bubble who="planner" label={`Plan v${p.version}`}>
              <PlanCard version={p.version} count={plans.length} plan={p.plan} open={p === latest} />
            </Bubble>
          </div>
        )
      })}
      {openGate && <GateActions q={openGate} onDone={reload} />}

      {thinking && <Thinking id={id} first={started} />}
      {!thinking && !openClarify.length && !openGate && ['planning', 'awaiting_input', 'awaiting_plan_gate'].includes(run.state) && (
        <p className="muted small">The run is {run.status}. Press Resume above if nothing is happening.</p>
      )}
      {!['planning', 'awaiting_input', 'awaiting_plan_gate'].includes(run.state) && latest && (
        <p className="muted small">Planning is finished — the run moved on to <strong>{run.state}</strong>.</p>
      )}
    </div>
  )
}

function Bubble({ who, label, children }: { who: 'you' | 'planner'; label: string; children: React.ReactNode }) {
  return (
    <div className={`bubble ${who}`}>
      <div className="who">{label}</div>
      {children}
    </div>
  )
}

function QuestionBlock({ q }: { q: Question }) {
  return (
    <div className="qblock">
      <div className="qtext">{q.question}</div>
      {q.meta?.why && <div className="muted small">{q.meta.why}</div>}
    </div>
  )
}

/** One form for every open question of the round; suggested answers are one-click chips, free text always works. */
function Answers({ questions, onDone }: { questions: Question[]; onDone: () => void }) {
  const [draft, setDraft] = useState<Record<number, string>>({})
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const ready = questions.every((q) => (draft[q.id] ?? '').trim())

  async function send() {
    setBusy(true)
    try {
      for (const q of questions) await api.answerQuestion(q.id, { answer: draft[q.id]!.trim() })
      setDraft({})
      setErr(null)
      onDone()
    } catch (e) {
      setErr((e as Error).message)
      onDone()
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="bubble you reply">
      <div className="who">Your answers</div>
      {questions.map((q, i) => (
        <div key={q.id} className="qblock">
          <div className="muted small">{i + 1}. {q.question}</div>
          <div className="chips">
            {(q.meta?.options ?? []).map((o, j) => (
              <button key={o} className={`chip ${draft[q.id] === o ? 'on' : ''}`} onClick={() => setDraft({ ...draft, [q.id]: o })}>{j === 0 && <em>recommended · </em>}{o}</button>
            ))}
          </div>
          <textarea rows={2} placeholder="Pick a suggestion or write your own answer…" value={draft[q.id] ?? ''} onChange={(e) => setDraft({ ...draft, [q.id]: e.target.value })} />
        </div>
      ))}
      {err && <p className="error">{err}</p>}
      <button className="primary" disabled={!ready || busy} onClick={send}>Send answer{questions.length > 1 ? 's' : ''}</button>
    </div>
  )
}

function GateActions({ q, onDone }: { q: Question; onDone: () => void }) {
  const [changes, setChanges] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  async function act(action: 'approve' | 'reject' | 'revise') {
    setBusy(true)
    try {
      await api.answerQuestion(q.id, { action, answer: action === 'revise' ? changes : undefined })
      setChanges('')
      setErr(null)
    } catch (e) {
      setErr((e as Error).message)
    } finally {
      setBusy(false)
      onDone()
    }
  }
  const why = /\(([^)]*)\)/.exec(q.question)?.[1]
  return (
    <div className="bubble you reply">
      <div className="who">Your decision on this plan</div>
      {why && <p className="muted small">Review required: {why}</p>}
      <textarea rows={3} placeholder="Want something changed? Describe it here, then press “Request changes”." value={changes} onChange={(e) => setChanges(e.target.value)} />
      <div className="row">
        <button className="primary" disabled={busy} onClick={() => act('approve')}>Approve and build</button>
        <button disabled={busy || !changes.trim()} onClick={() => act('revise')}>Request changes</button>
        <span className="spacer" />
        <button className="danger" disabled={busy} onClick={() => confirm('Reject this plan and end the run?') && act('reject')}>Reject</button>
      </div>
      {err && <p className="error">{err}</p>}
    </div>
  )
}

function Thinking({ id, first }: { id: string; first: boolean }) {
  const [last, setLast] = useState<LogLine | undefined>()
  const [secs, setSecs] = useState(0)
  useEffect(() => {
    const t0 = Date.now()
    const t = setInterval(() => setSecs(Math.floor((Date.now() - t0) / 1000)), 1000)
    const l = setInterval(() => api.log(id).then((r) => setLast(r[r.length - 1])).catch(() => {}), 2000)
    return () => { clearInterval(t); clearInterval(l) }
  }, [id])
  return (
    <div className="bubble planner thinking">
      <div className="who">Planner</div>
      <span className="dots"><i /><i /><i /></span> {first ? 'Reading the repository and your request' : 'Thinking about your answers'}… <span className="muted small">{secs}s · each planning round takes about a minute</span>
      {last && <div className="muted small mono">{last.line}</div>}
    </div>
  )
}
