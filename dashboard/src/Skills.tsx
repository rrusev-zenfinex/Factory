import { useEffect, useState } from 'react'
import { api, type Skill } from './api'
import { usePoll } from './hooks'

const ROLES: { key: string; label: string; does: string; model: string }[] = [
  { key: 'planner', label: 'Planner', does: 'Turns the work item into a typed plan (requirements, tasks, contracts, risk). Reads the repo and memory; asks you questions.', model: 'claude-opus-5-5' },
  { key: 'implementer', label: 'Implementer', does: 'Writes the code and unit tests in an isolated worktree. Sees failure reports only, never the integration tests.', model: 'claude-sonnet-5-5' },
  { key: 'tester', label: 'Integration tester', does: 'Writes black-box integration tests from the plan and contract only. Blind to the implementation.', model: 'claude-sonnet-5-5' },
  { key: 'arbiter', label: 'Arbiter', does: 'Decides whether a failing test is an implementation, test or plan problem.', model: 'claude-opus-5-5' },
  { key: 'reviewer', label: 'Reviewer', does: 'Fresh-context review of the diff against the plan: security, style, extensibility, clarity, plan adherence.', model: 'claude-opus-5-5' },
  { key: 'uiTester', label: 'UI tester', does: 'Writes Playwright browser tests from the plan’s UI acceptance criteria.', model: 'claude-sonnet-5-5' },
  { key: 'uxExpert', label: 'UX expert', does: 'Compares before/after screenshots and flags UX problems.', model: 'claude-opus-5-5' },
]

const KNOWN = ['claude-fable-5-2', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5']

export function Skills() {
  const loaded = usePoll(api.skills)
  const cfg = usePoll(api.settings, 5000)
  const [custom, setCustom] = useState(false)
  const [skills, setSkills] = useState<Skill[]>()
  const [role, setRole] = useState('planner')
  const [status, setStatus] = useState<string | null>(null)
  useEffect(() => { if (loaded.data && !skills) setSkills(loaded.data) }, [loaded.data, skills])
  if (!skills) return <p className={loaded.error ? 'error' : 'muted'}>{loaded.error ?? 'Loading…'}</p>

  const current = ROLES.find((r) => r.key === role)!
  const overrides = cfg.data?.models ?? {}
  const effective = (key: string) => overrides[key] || ROLES.find((r) => r.key === key)!.model
  // Fetch fresh settings first so a stale Settings page elsewhere can never be overwritten with old values.
  async function setModel(key: string, value: string) {
    try {
      const fresh = await api.settings()
      const models = { ...fresh.models, [key]: value }
      if (!value) delete models[key]
      await api.saveSettings({ ...fresh, models })
      cfg.reload()
      setStatus(value ? `Model for ${key} set to ${value}. Applies from the next agent call.` : `Model for ${key} reset to the default.`)
    } catch (e) {
      setStatus(`Not saved: ${(e as Error).message}`)
    }
  }
  const mine = skills.map((s, i) => ({ s, i })).filter(({ s }) => s.role === role)
  const patch = (i: number, p: Partial<Skill>) => setSkills(skills.map((s, j) => (j === i ? { ...s, ...p } : s)))
  async function save() {
    try {
      setSkills(await api.saveSkills(skills!))
      setStatus('Saved. Applies from the next agent call.')
    } catch (e) {
      setStatus(`Not saved: ${(e as Error).message}`)
    }
  }

  return (
    <section>
      <h2>Roles & skills</h2>
      <p className="muted small">A skill is an instruction block appended to a role’s system prompt. Enabled skills are applied on every call of that role. Per-stack rules still live under Memory → Conventions.</p>
      <div className="roles">
        <div>
          {ROLES.map((r) => {
            const n = skills.filter((s) => s.role === r.key && s.enabled).length
            return (
              <div key={r.key} className={`card role ${role === r.key ? 'sel' : ''}`} onClick={() => setRole(r.key)}>
                <div className="row"><strong>{r.label}</strong><span className="spacer" /><span className={`pill ${n ? 'ok' : ''}`}>{n} skill{n === 1 ? '' : 's'}</span></div>
                <div className="muted small mono">{effective(r.key)}{overrides[r.key] ? ' · custom' : ''}</div>
              </div>
            )
          })}
        </div>
        <div>
          <h3 style={{ marginTop: '.6rem' }}>{current.label}</h3>
          <p className="muted small">{current.does}</p>
          <div className="card">
            <label>Model for this role
              <select value={custom || (overrides[role] && !KNOWN.includes(overrides[role]!)) ? '__custom' : overrides[role] ?? ''}
                onChange={(e) => { if (e.target.value === '__custom') setCustom(true); else { setCustom(false); void setModel(role, e.target.value) } }}>
                <option value="">Default ({current.model})</option>
                {KNOWN.map((m) => <option key={m} value={m}>{m}</option>)}
                <option value="__custom">Custom model id…</option>
              </select>
            </label>
            {(custom || (overrides[role] && !KNOWN.includes(overrides[role]!))) && (
              <div className="row"><input defaultValue={overrides[role] ?? ''} placeholder="model id" id="custom-model" />
                <button onClick={() => { void setModel(role, (document.getElementById('custom-model') as HTMLInputElement).value.trim()); setCustom(false) }}>Apply</button></div>
            )}
          </div>
          {mine.length === 0 && <p className="muted">No skills for this role yet.</p>}
          {mine.map(({ s, i }) => (
            <div key={i} className="card">
              <div className="row">
                <input value={s.name} placeholder="Skill name, e.g. API error format" onChange={(e) => patch(i, { name: e.target.value })} />
                <label className="check" style={{ margin: 0 }}><input type="checkbox" checked={s.enabled} onChange={(e) => patch(i, { enabled: e.target.checked })} /> enabled</label>
                <button className="danger" onClick={() => setSkills(skills.filter((_, j) => j !== i))}>Delete</button>
              </div>
              <textarea rows={6} value={s.instructions} placeholder="Instructions the agent must follow…" onChange={(e) => patch(i, { instructions: e.target.value })} />
            </div>
          ))}
          <button onClick={() => setSkills([...skills, { role, name: '', instructions: '', enabled: true }])}>+ Add skill to {current.label}</button>
          <div className="row" style={{ marginTop: '1rem' }}>
            <button className="primary" onClick={save}>Save all skills</button>
            {status && <span className="small muted">{status}</span>}
          </div>
        </div>
      </div>
    </section>
  )
}
