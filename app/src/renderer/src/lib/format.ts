export function formatBytes(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n) || n < 0) return '—'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let v = n
  let i = 0
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i++
  }
  return `${v >= 100 || i === 0 ? v.toFixed(0) : v.toFixed(1)} ${units[i]}`
}

export function formatCount(n: number | null | undefined): string {
  if (n == null) return '—'
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`
  return String(n)
}

export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '—'
  const s = Math.round(seconds)
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ${s % 60}s`
  const h = Math.floor(m / 60)
  return `${h}h ${m % 60}m`
}

/**
 * Context window: `128k` for 128,000, `256k` for 262,144, `1M` for 1,048,576 or 1,000,000.
 * Decimal when the count is a round thousand, binary otherwise (how model cards quote them).
 */
export function formatCtx(n: number | null | undefined): string {
  if (n == null) return '—'
  if (n < 1000) return String(n)
  const k = n % 1000 === 0 ? 1000 : 1024
  return n >= k * k ? `${Math.round((n / (k * k)) * 10) / 10}M` : `${Math.round((n / k) * 10) / 10}k`
}

export function formatDate(iso: string | null | undefined): string {
  if (!iso) return ''
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleDateString()
}

/** Parameter count: `27B`, `1.5B`, `270M`. */
export function formatParams(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n) || n <= 0) return '—'
  const trim = (v: number, digits: number) => v.toFixed(digits).replace(/\.0$/, '')
  if (n >= 1e9) {
    const b = n / 1e9
    return `${trim(b, b < 10 ? 1 : 0)}B`
  }
  return `${trim(n / 1e6, 0)}M`
}

/** Estimated decode speed: `≈84 tok/s`, one decimal below 10. */
export function formatTps(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return '—'
  return `≈${n < 10 ? n.toFixed(1) : Math.round(n)} tok/s`
}

export function sleep(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>()
  setTimeout(resolve, ms)
  return promise
}
