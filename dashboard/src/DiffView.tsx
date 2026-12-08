import { useEffect, useMemo, useState } from 'react'

interface Row { left?: { n: number; t: string; kind: 'del' | 'ctx' }; right?: { n: number; t: string; kind: 'add' | 'ctx' } }
interface Hunk { header: string; rows: Row[] }
interface FileDiff { path: string; oldPath: string; status: 'added' | 'deleted' | 'modified' | 'renamed' | 'binary'; adds: number; dels: number; hunks: Hunk[] }

/** Parse `git diff` output into files â†’ hunks â†’ side-by-side rows (a run of removals is paired with the additions that follow it). */
export function parseDiff(text: string): FileDiff[] {
  const files: FileDiff[] = []
  const chunks = text.split(/^diff --git /m).slice(1)
  for (const chunk of chunks) {
    const lines = chunk.split(/\r?\n/)
    const m = /^a\/(.*?) b\/(.*)$/.exec(lines[0] ?? '')
    const f: FileDiff = { path: m?.[2] ?? lines[0] ?? '?', oldPath: m?.[1] ?? '', status: 'modified', adds: 0, dels: 0, hunks: [] }
    let i = 1
    for (; i < lines.length && !lines[i]!.startsWith('@@'); i++) {
      const l = lines[i]!
      if (l.startsWith('new file mode')) f.status = 'added'
      else if (l.startsWith('deleted file mode')) f.status = 'deleted'
      else if (l.startsWith('rename to ')) f.status = 'renamed'
      else if (l.startsWith('Binary files') || l.startsWith('GIT binary patch')) f.status = 'binary'
      else if (l.startsWith('+++ b/')) f.path = l.slice(6)
      else if (l.startsWith('--- a/')) f.oldPath = l.slice(6)
    }
    let hunk: Hunk | null = null
    let oldN = 0, newN = 0
    let dels: { n: number; t: string }[] = []
    let adds: { n: number; t: string }[] = []
    const flush = () => {
      const k = Math.max(dels.length, adds.length)
      for (let j = 0; j < k; j++) {
        const d = dels[j], a = adds[j]
        hunk!.rows.push({ left: d && { n: d.n, t: d.t, kind: 'del' }, right: a && { n: a.n, t: a.t, kind: 'add' } })
      }
      dels = []; adds = []
    }
    for (; i < lines.length; i++) {
      const l = lines[i]!
      if (l.startsWith('@@')) {
        if (hunk) flush()
        const h = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(l)
        oldN = Number(h?.[1] ?? 1); newN = Number(h?.[2] ?? 1)
        hunk = { header: l, rows: [] }
        f.hunks.push(hunk)
        continue
      }
      if (!hunk) continue
      if (l.startsWith('+')) { adds.push({ n: newN++, t: l.slice(1) }); f.adds++ }
      else if (l.startsWith('-')) { dels.push({ n: oldN++, t: l.slice(1) }); f.dels++ }
      else if (l.startsWith('\\')) continue // "\ No newline at end of file"
      else if (l.startsWith(' ')) {
        flush()
        const t = l.slice(1)
        hunk.rows.push({ left: { n: oldN++, t, kind: 'ctx' }, right: { n: newN++, t, kind: 'ctx' } })
      }
    }
    if (hunk) flush()
    files.push(f)
  }
  return files
}

const BADGE: Record<FileDiff['status'], string> = { added: 'ok', deleted: 'bad', modified: 'run', renamed: 'warn', binary: 'warn' }

/** Split (side-by-side) diff, one file at a time, with space between hunks. */
export function DiffView({ diff }: { diff: string }) {
  const files = useMemo(() => parseDiff(diff), [diff])
  const [idx, setIdx] = useState(0)
  useEffect(() => { if (idx >= files.length) setIdx(0) }, [files.length, idx])
  if (files.length === 0) return <p className="muted">No changes.</p>
  const f = files[Math.min(idx, files.length - 1)]!
  const cur = Math.min(idx, files.length - 1)
  return (
    <div className="dv">
      <aside className="dv-files">
        {files.map((x, i) => (
          <button key={x.path + i} type="button" className={i === cur ? 'dv-file active' : 'dv-file'} onClick={() => setIdx(i)} title={x.path}>
            <span className="dv-name">{x.path.split('/').pop()}</span>
            <span className="dv-dir muted small">{x.path.includes('/') ? x.path.slice(0, x.path.lastIndexOf('/')) : ''}</span>
            <span className="dv-stat small"><span className="add-text">+{x.adds}</span> <span className="del-text">âˆ’{x.dels}</span></span>
          </button>
        ))}
      </aside>
      <div className="dv-main">
        <div className="dv-bar">
          <button type="button" disabled={cur === 0} onClick={() => setIdx(cur - 1)}>â†</button>
          <span className="small muted">{cur + 1} / {files.length}</span>
          <button type="button" disabled={cur === files.length - 1} onClick={() => setIdx(cur + 1)}>â†’</button>
          <strong className="dv-path">{f.status === 'renamed' ? `${f.oldPath} â†’ ${f.path}` : f.path}</strong>
          <span className={`pill ${BADGE[f.status]}`}>{f.status}</span>
          <span className="spacer" />
          <span className="small"><span className="add-text">+{f.adds}</span> <span className="del-text">âˆ’{f.dels}</span></span>
        </div>
        {f.hunks.length === 0 && <p className="muted">{f.status === 'binary' ? 'Binary file not shown.' : 'No textual changes (mode or rename only).'}</p>}
        {f.hunks.map((h, hi) => (
          <div className="dv-hunk" key={hi}>
            <div className="dv-hunk-head">{h.header}</div>
            <div className="dv-grid">
              {h.rows.map((r, ri) => (
                <div className="dv-row" key={ri}>
                  <Cell side="left" c={r.left} />
                  <Cell side="right" c={r.right} />
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}

function Cell({ side, c }: { side: 'left' | 'right'; c?: { n: number; t: string; kind: string } }) {
  return (
    <div className={`dv-cell ${side} ${c ? c.kind : 'empty'}`}>
      <span className="dv-n">{c?.n ?? ''}</span>
      <span className="dv-t">{c ? c.t || ' ' : ''}</span>
    </div>
  )
}
