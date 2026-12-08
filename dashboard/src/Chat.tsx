import { useEffect, useRef, useState } from 'react'
import { api, type LogLine, type Question, type RunDetail } from './api'
import { PlanCard } from './RunView'

/** The planning conversation: your request, the planner's questions (with suggested answers), your answers, and the plan to review. */
export function Chat({ id, data, reload, onApproved }: { id: string; data: RunDetail; reload: () => void; onApproved?: () => void }) {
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
            {qs.filter((q) => q.answer !== null).map((q) => <QuestionBlock key={q.id} q={q} />)}{qs.some((q) => q.answer === null) && <p className="muted small">{qs.filter((q) => q.answer === null).length} more question(s) to go, asked one at a time below.</p>}
          </Bubble>
          {qs.some((q) => q.answer !== null) && (
            <Bubble who="you" label="Your answers">
              {qs.filter((q) => q.answer !== null).map((q) => <div key={q.id} className="answer"><span className="muted small">{q.question}</span><br />{q.answer}</div>)}
            </Bubble>
          )}
        </div>
      ))}

      {openClarify.length > 0 && <Answers questions={openClarify} all={clarify} onDone={reload} />}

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
      {openGate && <GateActions q={openGate} onDone={reload} onApproved={onApproved} />}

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

/** One question at a time: suggested answers are one-click chips, free text always works. The planner continues once the last one is answered. */
function Answers({ questions, all, onDone }: { questions: Question[]; all: Question[]; onDone: () => void }) {
  const q = questions[0]!
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const box = useRef<HTMLTextAreaElement>(null)
  const round = q.meta?.round ?? 0
  const inRound = all.filter((x) => (x.meta?.round ?? 0) === round)
  const position = inRound.findIndex((x) => x.id === q.id) + 1
  const isAssumption = !!q.meta?.assumption
  const answer = draft.trim()
  // "No, instead: " alone is not an answer yet.
  const ready = answer.length > 0 && !/^no, instead:$/i.test(answer)

  useEffect(() => { setDraft(''); setErr(null) }, [q.id])

  async function send() {
    setBusy(true)
    try {
      await api.answerQuestion(q.id, { answer })
      setErr(null)
    } catch (e) {
      setErr((e as Error).message)
    } finally {
      setBusy(false)
      onDone()
    }
  }

  return (
    <div className="bubble you reply">
      <div className="who">
        {isAssumption ? 'Assumption to confirm' : 'Your answer'}
        <span className="muted small"> · question {position || 1} of {inRound.length || 1}{questions.length > 1 ? ` · ${questions.length - 1} more after this` : ' · the planner continues after this one'}</span>
      </div>
      <div className="qblock">
        <div className="qtext pre-wrap">{q.question}</div>
        {q.meta?.why && <div className="muted small">{q.meta.why}</div>}
        <div className="chips">
          {(q.meta?.options ?? []).map((o, j) => (
            <button key={o} type="button" className={`chip ${draft === o ? 'on' : ''}`} onClick={() => { setDraft(o); if (o.endsWith(': ')) setTimeout(() => box.current?.focus(), 0) }}>{j === 0 && !isAssumption && <em>recommended · </em>}{o}</button>
          ))}
        </div>
        <textarea ref={box} rows={2} placeholder="Pick a suggestion or write your own answer…" value={draft} onChange={(e) => setDraft(e.target.value)} />
      </div>
      {err && <p className="error">{err}</p>}
      <button className="primary" disabled={!ready || busy} onClick={send}>{questions.length > 1 ? 'Send and next question' : 'Send answer'}</button>
    </div>
  )
}
function GateActions({ q, onDone, onApproved }: { q: Question; onDone: () => void; onApproved?: () => void }) {
  const [changes, setChanges] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  async function act(action: 'approve' | 'reject' | 'revise') {
    setBusy(true)
    try {
      await api.answerQuestion(q.id, { action, answer: action === 'revise' ? changes : undefined })
      setChanges('')
      setErr(null)
      if (action === 'approve') onApproved?.() // building starts: take the human to the live runs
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
