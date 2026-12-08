import { useCallback, useEffect, useRef, useState } from 'react'

export interface Polled<T> {
  data: T | undefined
  error: string | null
  reload: () => void
}

/** Load `fn` now and then every `ms` (0 = once). Errors keep the last good data on screen. */
export function usePoll<T>(fn: () => Promise<T>, ms = 0): Polled<T> {
  const [data, setData] = useState<T>()
  const [error, setError] = useState<string | null>(null)
  const fnRef = useRef(fn)
  fnRef.current = fn

  const reload = useCallback(() => {
    fnRef.current().then(
      (d) => {
        setData(d)
        setError(null)
      },
      (e: Error) => setError(e.message),
    )
  }, [])

  useEffect(() => {
    reload()
    if (!ms) return
    const t = setInterval(reload, ms)
    return () => clearInterval(t)
  }, [reload, ms])

  return { data, error, reload }
}

export const usd = (n: number): string => `$${n.toFixed(n < 1 ? 4 : 2)}`
export const when = (iso: string): string => new Date(iso).toLocaleString()
