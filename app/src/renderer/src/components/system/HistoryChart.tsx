import { Sparkline } from '../telemetry'
import { TileLabel } from '../ui'

/** Labelled sparkline with the current value and the series peak. Percent charts pass `max={100}`. */
export function HistoryChart({
  label,
  values,
  max,
  format,
  stroke,
  height = 64
}: {
  label: string
  values: number[]
  max?: number
  format: (n: number) => string
  stroke?: string
  height?: number
}) {
  const current = values.at(-1)
  const peak = values.length > 0 ? Math.max(...values) : undefined
  return (
    <div className="min-w-0">
      <TileLabel
        right={
          <span className="tabular-nums">
            <span className="text-fg">{current != null ? format(current) : '—'}</span>
            <span className="text-dim"> · MAX {peak != null ? format(peak) : '—'}</span>
          </span>
        }
      >
        {label}
      </TileLabel>
      <Sparkline values={values} max={max} stroke={stroke} height={height} className="mt-2" />
    </div>
  )
}

/** Compact segmented control (one choice of a few). */
export function Segmented<T extends string>({
  value,
  options,
  onChange
}: {
  value: T
  options: { value: T; label: string }[]
  onChange: (v: T) => void
}) {
  return (
    <div className="flex overflow-hidden rounded-lg border border-line2">
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          aria-pressed={value === o.value}
          onClick={() => onChange(o.value)}
          className={`px-3 py-1 font-mono text-[11px] tracking-[0.04em] transition-colors ${
            value === o.value ? 'bg-signal/15 text-signal' : 'text-mute hover:text-fg'
          }`}
        >
          {o.label}
        </button>
      ))}
    </div>
  )
}

export const pct = (n: number) => `${n.toFixed(0)}%`
