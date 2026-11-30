import { useMemo } from 'react'
import { formatBytes } from '../lib/format'
import { footprint } from '../lib/hooks'
import type { Model } from '../types'

const MODEL_COLORS = ['bg-signal shadow-[0_0_6px_rgba(255,91,26,0.35)]', 'bg-fg']
const KV_CELL = 'bg-[repeating-linear-gradient(135deg,#ff5b1a_0_2px,transparent_2px_5px)]'
const FREE_CELL = 'bg-[#1c1e1b]'

interface Segment {
  key: string
  label: string
  bytes: number
  cell: string
  swatch: string
}

/** Segments for the memory map: one per loaded model's weights, then all KV caches together. */
function segmentsFor(models: Model[]): Segment[] {
  const segs: Segment[] = models.map((m, i) => ({
    key: m.id,
    label: `${m.display_name} ${formatBytes(m.size_bytes)}`,
    bytes: m.size_bytes,
    cell: MODEL_COLORS[i % MODEL_COLORS.length],
    swatch: MODEL_COLORS[i % MODEL_COLORS.length]
  }))
  const kv = models.reduce((sum, m) => sum + footprint(m).kv, 0)
  if (kv > 0) segs.push({ key: 'kv', label: `KV ${formatBytes(kv)}`, bytes: kv, cell: KV_CELL, swatch: KV_CELL })
  return segs
}

/**
 * Unified-memory map: the GPU budget drawn as a grid of cells, filled in order by each loaded
 * model's weights and then the estimated KV caches.
 */
export function MemoryMap({
  models,
  budget,
  columns = 40,
  rows = 3,
  cellClass = 'h-[22px]',
  legend = true
}: {
  models: Model[]
  budget: number
  columns?: number
  rows?: number
  cellClass?: string
  legend?: boolean
}) {
  const segs = useMemo(() => segmentsFor(models), [models])
  const total = columns * rows
  const cells = useMemo(() => {
    const out: string[] = []
    const per = budget > 0 ? budget / total : 0
    let used = 0
    for (const s of segs) {
      used += s.bytes
      const upto = per > 0 ? Math.min(total, Math.ceil(used / per)) : 0
      while (out.length < upto) out.push(s.cell)
    }
    while (out.length < total) out.push(FREE_CELL)
    return out
  }, [segs, budget, total])
  const usedBytes = segs.reduce((s, x) => s + x.bytes, 0)
  return (
    <div>
      <div className="grid gap-[3px]" style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}>
        {cells.map((c, i) => (
          <i key={i} className={`rounded-[2px] ${cellClass} ${c}`} />
        ))}
      </div>
      {legend && (
        <div className="mt-2.5 flex flex-wrap gap-x-3.5 gap-y-1 font-mono text-[10px] uppercase tracking-[0.06em] text-mute">
          {segs.map((s) => (
            <span key={s.key} className="flex items-center gap-1.5">
              <i className={`inline-block h-[7px] w-[7px] rounded-[1px] ${s.swatch}`} />
              {s.label}
            </span>
          ))}
          <span className="flex items-center gap-1.5">
            <i className={`inline-block h-[7px] w-[7px] rounded-[1px] ${FREE_CELL}`} />
            Free {formatBytes(Math.max(0, budget - usedBytes))}
          </span>
        </div>
      )}
    </div>
  )
}

/** Polyline of a series (oldest → newest), scaled to `max` (default: its own max). */
export function Sparkline({
  values,
  stroke = '#ff5b1a',
  fill,
  height = 60,
  max: maxProp,
  className = ''
}: {
  values: number[]
  stroke?: string
  fill?: string
  height?: number
  max?: number
  className?: string
}) {
  if (values.length < 2) {
    return <div className={className} style={{ height }} />
  }
  const max = maxProp ?? (Math.max(...values) || 1)
  const pad = 4
  const pts = values.map((v, i) => [(i / (values.length - 1)) * 300, height - pad - (v / max) * (height - pad * 2)])
  const line = pts.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ')
  return (
    <svg viewBox={`0 0 300 ${height}`} preserveAspectRatio="none" className={`w-full ${className}`} style={{ height }}>
      {fill && <polygon points={`0,${height} ${line} 300,${height}`} fill={fill} />}
      <polyline fill="none" stroke={stroke} strokeWidth="1.75" vectorEffect="non-scaling-stroke" points={line} />
    </svg>
  )
}

/** Horizontal stacked bar (fractions of `total`), remaining track drawn dark. */
export function StackBar({
  parts,
  total,
  className = 'h-2.5'
}: {
  parts: { value: number; className: string }[]
  total: number
  className?: string
}) {
  return (
    <div className={`flex gap-[2px] ${className}`}>
      {parts.map((p, i) =>
        p.value > 0 ? (
          <i
            key={i}
            className={`rounded-[2px] ${p.className}`}
            style={{ width: `${Math.max(1, (p.value / Math.max(total, 1)) * 100)}%` }}
          />
        ) : null
      )}
      <i className="flex-1 rounded-[2px] bg-[#1c1e1b]" />
    </div>
  )
}
