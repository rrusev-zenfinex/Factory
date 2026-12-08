import { useEffect, useState } from 'react'
import { api, type Settings as S, type TargetCheck } from './api'
import { usePoll } from './hooks'

const TRIGGERS = ['auth', 'breaking_contract', 'cross_service', 'dependencies', 'infra_iam_prod', 'migrations_secrets']
const ROLES = ['planner', 'implementer', 'tester', 'arbiter', 'reviewer', 'uiTester', 'uxExpert']

export function Settings() {
  const loaded = usePoll(api.settings)
  const doctor = usePoll(api.doctor)
  const worker = usePoll(api.worker, 3000)
  const [s, setS] = useState<S>()
  const [status, setStatus] = useState<string | null>(null)
  const [checks, setChecks] = useState<Record<number, TargetCheck>>({})

  useEffect(() => { if (loaded.data && !s) setS(loaded.data) }, [loaded.data, s])
  if (!s) return <p className={loaded.error ? 'error' : 'muted'}>{loaded.error ?? 'Loading…'}</p>

  const set = (p: Partial<S>) => setS({ ...s, ...p })
  async function save() {
    try {
      setS(await api.saveSettings(s!))
      setStatus('Saved. Changes apply to the next run.')
    } catch (e) {
      setStatus(`Not saved: ${(e as Error).message}`)
    }
  }

  return (
    <section>
      <h2>Settings</h2>

      <h3>Worker</h3>
      <div className="card row">
        <span className={`pill ${worker.data?.enabled ? 'ok' : 'warn'}`}>{worker.data?.enabled ? 'taking work' : 'paused'}</span>
        <span className="muted small">{worker.data?.active ? `working on run ${worker.data.active.runId}` : 'idle'}</span>
        <span className="spacer" />
        <button onClick={async () => { await api.setWorker(!worker.data?.enabled); worker.reload(); loaded.reload() }}>
          {worker.data?.enabled ? 'Pause queue' : 'Resume queue'}
        </button>
        <span className="muted small">Pausing never interrupts a run that is already in progress.</span>
      </div>

      <h3>Target repositories</h3>
      <div className="card">
        {s.targets.length === 0 && <p className="muted">None yet. The factory only works on repositories listed here.</p>}
        {s.targets.map((t, i) => (
          <div key={i} style={{ marginBottom: '.6rem' }}>
            <div className="row">
              <input style={{ maxWidth: 160 }} value={t.name} placeholder="name" onChange={(e) => set({ targets: s.targets.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)) })} />
              <input value={t.path} placeholder="D:\path\to\repo" onChange={(e) => set({ targets: s.targets.map((x, j) => (j === i ? { ...x, path: e.target.value } : x)) })} />
              <button onClick={async () => setChecks({ ...checks, [i]: await api.validateTarget(t.path) })}>Validate</button>
              <button onClick={async () => { try { const r = await api.reindex(t.name); setStatus(`Re-indexed ${t.name}: ${r.services} service(s) at ${r.head.slice(0, 8)}`) } catch (e) { setStatus((e as Error).message) } }}>Re-index memory</button>
              <button className="danger" onClick={() => set({ targets: s.targets.filter((_, j) => j !== i) })}>Remove</button>
            </div>
            {checks[i] && (
              <p className={`small ${checks[i]!.ok ? 'muted' : 'error'}`}>
                {checks[i]!.ok ? `✓ ${checks[i]!.services.map((v) => `${v.name} (${v.stack}${v.ui ? ', ui' : ''})`).join(', ') || 'git repo'}${checks[i]!.warning ? ` — ${checks[i]!.warning}` : ''}` : checks[i]!.error}
              </p>
            )}
          </div>
        ))}
        <button onClick={() => set({ targets: [...s.targets, { name: '', path: '' }] })}>+ Add target</button>
      </div>

      <h3>Defaults</h3>
      <div className="card cols">
        <label className="check"><input type="checkbox" checked={s.defaults.createPr} onChange={(e) => set({ defaults: { ...s.defaults, createPr: e.target.checked } })} /> Real PRs by default (otherwise dry run)</label>
        <label>Soft budget per run (USD)
          <input type="number" min="0.5" step="0.5" value={s.defaults.budgetUsd} onChange={(e) => set({ defaults: { ...s.defaults, budgetUsd: Number(e.target.value) } })} />
        </label>
      </div>

      <h3>Loop caps (rounds before escalating to a human)</h3>
      <div className="card cols">
        {(Object.keys(s.caps) as (keyof S['caps'])[]).map((k) => (
          <label key={k}>{k}
            <input type="number" min={1} max={10} value={s.caps[k]} onChange={(e) => set({ caps: { ...s.caps, [k]: Number(e.target.value) } })} />
          </label>
        ))}
      </div>

      <h3>Plans that need human approval before building</h3>
      <div className="card">
        {TRIGGERS.map((t) => (
          <label key={t} className="check">
            <input type="checkbox" checked={s.gateRules.requireHumanFor.includes(t)}
              onChange={(e) => set({ gateRules: { requireHumanFor: e.target.checked ? [...s.gateRules.requireHumanFor, t] : s.gateRules.requireHumanFor.filter((x) => x !== t) } })} /> {t}
          </label>
        ))}
      </div>

      <h3>Models per role (blank = built-in default)</h3>
      <div className="card cols">
        {ROLES.map((r) => (
          <label key={r}>{r}
            <input value={s.models[r] ?? ''} onChange={(e) => set({ models: { ...s.models, [r]: e.target.value } })} />
          </label>
        ))}
      </div>

      <div className="row" style={{ marginTop: '1rem' }}>
        <button className="primary" onClick={save}>Save settings</button>
        {status && <span className="small muted">{status}</span>}
      </div>

      <h3>System health</h3>
      <div className="card">
        {(doctor.data ?? []).map((c) => (
          <div key={c.name} className="row small"><span className={`pill ${c.ok ? 'ok' : 'warn'}`}>{c.ok ? 'ok' : 'check'}</span> <strong>{c.name}</strong> <span className="muted">{c.detail}</span></div>
        ))}
        <button style={{ marginTop: '.5rem' }} onClick={doctor.reload}>Re-check</button>
      </div>
    </section>
  )
}
