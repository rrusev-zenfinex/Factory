import { useState } from 'react'
import { createPortal } from 'react-dom'
import { api, type RunOptions } from './api'
import { usePoll } from './hooks'

export function NewItem({ onQueued, onOpenRun, onClose }: { onQueued: () => void; onOpenRun: (id: string) => void; onClose: () => void }) {
  const settings = usePoll(api.settings)
  const [adapter, setAdapter] = useState('prompt')
  const [ref, setRef] = useState('')
  const [target, setTarget] = useState('')
  const [dryRun, setDryRun] = useState(false)
  const [review, setReview] = useState<boolean | null>(null)
  const [starting, setStarting] = useState<string | null>(null)
  const [budget, setBudget] = useState('')
  const [model, setModel] = useState('')
  const [stopAfter, setStopAfter] = useState('')
  const [stubs, setStubs] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const targets = settings.data?.targets ?? []
  const chosen = target || targets[0]?.name || ''
  const rev = review ?? settings.data?.defaults.reviewPlan ?? true

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setBusy(true)
    try {
      const options: Partial<RunOptions> = { createPr: !dryRun, reviewPlan: rev, stubs, stopAfter: stopAfter || null, model: model.trim() || null }
      if (budget.trim()) options.budgetUsd = Number(budget)
      const item = await api.enqueue({ adapter, ref: ref.trim(), target: chosen, options })
      setRef('')
      setErr(null)
      // Jump straight into the planning chat as soon as the worker has started the run.
      setStarting('Waiting for the worker to pick this up…')
      for (let i = 0; i < 90; i++) {
        const q = (await api.queue()).find((x) => x.id === item.id)
        if (q?.runId) { onClose(); return onOpenRun(q.runId) }
        if (q && q.status !== 'queued' && q.status !== 'running') break
        if (i === 5) setStarting('Another run is being worked on; yours is next in the queue…')
        await new Promise((r) => setTimeout(r, 1000))
      }
      onQueued()
      onClose()
    } catch (x) {
      setErr((x as Error).message)
    } finally {
      setBusy(false)
      setStarting(null)
    }
  }

  return createPortal(
    <div className="modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget && !busy) onClose() }}>
    <section className="modal" role="dialog" aria-modal="true" aria-label="New work item">
      <div className="row"><h2>New work item</h2><span className="spacer" /><button type="button" onClick={onClose} disabled={busy} aria-label="Close">✕</button></div>
      <p className="muted small">Describe what you want (or point at an issue). The planner will read the repository and ask you questions in a chat until the plan is clear.</p>
      {settings.data && targets.length === 0 && <p className="warn-text">No target repositories yet. Add one under Settings first.</p>}
      <form onSubmit={submit} className="modal-form">
        <div className="modal-body">
        <label>Source
          <select value={adapter} onChange={(e) => setAdapter(e.target.value)}>
            <option value="prompt">Prompt</option>
            <option value="github">GitHub issue</option>
          </select>
        </label>
        <label className={adapter === 'prompt' ? 'grow' : ''}>{adapter === 'prompt' ? 'Prompt' : 'Issue reference (owner/repo#123)'}
          <textarea value={ref} onChange={(e) => setRef(e.target.value)} rows={adapter === 'prompt' ? 4 : 1} />
        </label>
        <label>Target repository
          <select value={chosen} onChange={(e) => setTarget(e.target.value)}>
            {targets.map((t) => <option key={t.name} value={t.name}>{t.name} — {t.path}</option>)}
          </select>
        </label>
        <label className="check"><input type="checkbox" checked={rev} onChange={(e) => setReview(e.target.checked)} /> Review the plan with me before building (recommended)</label>
        <label className="check"><input type="checkbox" checked={dryRun} onChange={(e) => setDryRun(e.target.checked)} /> Dry run (don't open a PR or merge; off = open a real PR, review it, wait for CI and merge)</label>
        <details>
          <summary>More options</summary>
          <div className="cols">
            <label>Budget for this run (USD, blank = default {settings.data?.defaults.budgetUsd ?? 5})
              <input value={budget} onChange={(e) => setBudget(e.target.value)} inputMode="decimal" />
            </label>
            <label>Model override for all roles (blank = per-role defaults)
              <input value={model} onChange={(e) => setModel(e.target.value)} placeholder="claude-sonnet-5-5" />
            </label>
            <label>Stop after stage
              <select value={stopAfter} onChange={(e) => setStopAfter(e.target.value)}>
                <option value="">(run to the end)</option>
                {['planning', 'awaiting_plan_gate', 'building', 'integration', 'gates', 'pr_open', 'review', 'ui_verify', 'ci_wait'].map((s) => <option key={s}>{s}</option>)}
              </select>
            </label>
          </div>
          <label className="check"><input type="checkbox" checked={stubs} onChange={(e) => setStubs(e.target.checked)} /> Stub agents (only the planner is real; nothing is implemented or merged)</label>
        </details>
        </div>
        <div className="modal-foot">
          {err && <p className="error">{err}</p>}
          {starting && <span className="muted small">{starting}</span>}
          <span className="spacer" />
          <button type="button" onClick={onClose} disabled={busy}>Cancel</button>
          <button className="primary" disabled={busy || !ref.trim() || !chosen}>{starting ? 'Starting…' : 'Start planning'}</button>
        </div>
      </form>
    </section>
    </div>,
    document.body,
  )
}
