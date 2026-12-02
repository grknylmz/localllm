import type { ButtonHTMLAttributes, HTMLAttributes, ReactNode } from 'react'
import type { ModelState } from '../lib/hooks'
import type { Fit, Model } from '../types'
import { ViewLogsLink } from './RuntimeHints'

type Variant = 'primary' | 'accent' | 'secondary' | 'ghost' | 'danger'

const variantClass: Record<Variant, string> = {
  // Lime fill: the one "go" action on a surface.
  primary: 'bg-live text-[#090a09] border-live hover:brightness-110 disabled:opacity-40',
  // Orange outline: secondary actions that start activity (Load, Download…).
  accent: 'border-signal text-signal hover:bg-signal/10 disabled:opacity-40',
  secondary: 'border-line2 text-fg hover:border-[#4a4e46] hover:bg-tile2 disabled:text-dim',
  ghost: 'border-transparent text-mute hover:text-fg hover:bg-tile2 disabled:text-dim',
  danger: 'border-fault/50 text-fault hover:bg-fault/10 disabled:opacity-40'
}

export function Button({
  variant = 'secondary',
  size = 'md',
  className = '',
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; size?: 'sm' | 'md' }) {
  const sz = size === 'sm' ? 'h-7 px-2.5 text-[11px]' : 'h-8 px-3 text-[12px]'
  return (
    <button
      {...props}
      className={`inline-flex shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg border font-mono font-medium tracking-[0.02em] transition-colors disabled:cursor-not-allowed ${sz} ${variantClass[variant]} ${className}`}
    />
  )
}

/** Panel with HUD corner brackets. `live` renders the solid lime variant. */
export function Tile({
  live = false,
  className = '',
  ...props
}: HTMLAttributes<HTMLDivElement> & { live?: boolean }) {
  return <div {...props} className={`${live ? 'tile-live' : 'tile'} flex min-h-0 flex-col ${className}`} />
}

/** Uppercase mono caption for a tile; `right` content is pushed to the far edge. */
export function TileLabel({
  children,
  icon,
  right,
  className = ''
}: {
  children: ReactNode
  icon?: ReactNode
  right?: ReactNode
  className?: string
}) {
  return (
    <div className={`hud-label flex items-center gap-2 ${className}`}>
      {icon}
      <span className="min-w-0 truncate">{children}</span>
      {right !== undefined && <span className="ml-auto flex shrink-0 items-center gap-2">{right}</span>}
    </div>
  )
}

const LED: Record<string, string> = {
  // Green: a model loaded and ready.
  ok: 'bg-ok shadow-[0_0_0_3px_rgba(61,220,132,0.16),0_0_8px_rgba(61,220,132,0.7)]',
  live: 'bg-live shadow-glow-live',
  // Ring: a model that is not loaded.
  hollow: 'bg-transparent shadow-[inset_0_0_0_1.5px_#55584f]',
  signal: 'bg-signal shadow-glow-signal',
  warn: 'bg-warn',
  fault: 'bg-fault',
  off: 'bg-dim',
  fg: 'bg-fg'
}

export function Led({ color = 'live', pulse = false, className = '' }: { color?: keyof typeof LED; pulse?: boolean; className?: string }) {
  return <span className={`inline-block h-[7px] w-[7px] shrink-0 rounded-full ${LED[color]} ${pulse ? 'animate-pulse' : ''} ${className}`} />
}

export function Kbd({ children, className = '' }: { children: ReactNode; className?: string }) {
  return (
    <kbd className={`rounded-md border border-line2 px-1.5 py-px font-mono text-[10.5px] text-mute ${className}`}>{children}</kbd>
  )
}

/** Big display number with a mono unit suffix. */
export function BigNum({
  value,
  unit,
  className = 'text-[56px]',
  unitClassName = 'text-mute'
}: {
  value: ReactNode
  unit?: ReactNode
  className?: string
  unitClassName?: string
}) {
  return (
    <div className={`font-bold leading-[0.95] tracking-[-0.05em] tabular-nums ${className}`}>
      {value}
      {unit !== undefined && (
        <small className={`ml-1.5 font-mono text-[12px] font-normal tracking-[0.04em] ${unitClassName}`}>{unit}</small>
      )}
    </div>
  )
}

/** Segmented progress bar (`value` 0..1). */
export function SegBar({
  value,
  segments = 24,
  color = 'bg-signal',
  className = 'h-3.5',
  gap = 'gap-[2px]'
}: {
  value: number
  segments?: number
  color?: string
  className?: string
  gap?: string
}) {
  const on = Math.round(Math.max(0, Math.min(1, value)) * segments)
  return (
    <div className={`flex ${gap}`}>
      {Array.from({ length: segments }, (_, i) => (
        <i key={i} className={`flex-1 rounded-[2px] ${className} ${i < on ? color : 'bg-[#1c1e1b]'}`} />
      ))}
    </div>
  )
}

const badgeColors: Record<string, string> = {
  neutral: 'border-line2 text-[#b4b6af]',
  live: 'border-live/40 text-live',
  green: 'border-live/40 text-live',
  signal: 'border-signal/50 text-signal',
  indigo: 'border-signal/50 text-signal',
  amber: 'border-warn/40 text-warn',
  red: 'border-fault/40 text-fault',
  sky: 'border-line2 text-fg'
}

export function Badge({ children, color = 'neutral', title }: { children: ReactNode; color?: string; title?: string }) {
  return (
    <span
      title={title}
      className={`inline-flex items-center gap-1 whitespace-nowrap rounded-md border px-1.5 py-px font-mono text-[10.5px] tracking-[0.04em] ${badgeColors[color] ?? badgeColors.neutral}`}
    >
      {children}
    </span>
  )
}

export function FitBadge({ fit }: { fit: Fit }) {
  if (fit === 'fits') return <Badge color="live">Fits</Badge>
  if (fit === 'tight') return <Badge color="amber">Tight</Badge>
  return <Badge color="red">Too large</Badge>
}

export function StatePill({ state }: { state: ModelState }) {
  const map: Record<ModelState, { label: string; led: keyof typeof LED; text: string; pulse?: boolean }> = {
    unloaded: { label: 'Not loaded', led: 'off', text: 'text-mute' },
    loading: { label: 'Loading', led: 'warn', text: 'text-warn', pulse: true },
    ready: { label: 'Ready', led: 'live', text: 'text-live' },
    error: { label: 'Error', led: 'fault', text: 'text-fault' }
  }
  const m = map[state]
  return (
    <span className={`inline-flex items-center gap-1.5 whitespace-nowrap font-mono text-[11px] tracking-[0.06em] ${m.text}`}>
      <Led color={m.led} pulse={m.pulse} />
      {m.label}
    </span>
  )
}

export function Spinner({ className = '' }: { className?: string }) {
  return (
    <span className={`inline-block h-4 w-4 animate-spin rounded-full border-2 border-line2 border-t-signal ${className}`} />
  )
}

export function ErrorText({ children }: { children: ReactNode }) {
  if (!children) return null
  return (
    <div className="rounded-lg border border-fault/30 bg-fault/5 px-3 py-2 text-[13px] text-fault">{children}</div>
  )
}

/** Mono key/value row (`k` muted on the left). */
export function KvRow({ k, children }: { k: string; children: ReactNode }) {
  return (
    <div className="flex items-center justify-between py-[7px] font-mono text-[11px] tabular-nums">
      <span className="tracking-[0.06em] text-mute">{k}</span>
      <span>{children}</span>
    </div>
  )
}

export function Modal({
  title,
  onClose,
  children,
  width = 'max-w-lg'
}: {
  title: string
  onClose: () => void
  children: ReactNode
  width?: string
}) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-6" onMouseDown={onClose}>
      <div
        className={`tile flex max-h-full w-full flex-col ${width} shadow-[0_30px_80px_rgba(0,0,0,0.6)]`}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="flex shrink-0 items-center justify-between border-b border-line px-5 py-3.5">
          <h2 className="text-[14px] font-semibold tracking-tight">{title}</h2>
          <button className="text-mute hover:text-fg" onClick={onClose} aria-label="Close">
            ✕
          </button>
        </div>
        {/* Taller than the window: the body scrolls under a fixed title row. */}
        <div className="min-h-0 overflow-y-auto p-5">{children}</div>
      </div>
    </div>
  )
}

export function ModelSelect({
  models,
  value,
  onChange,
  placeholder = 'Select a model',
  className = ''
}: {
  models: Model[]
  value: string | null
  onChange: (id: string | null) => void
  placeholder?: string
  className?: string
}) {
  return (
    <select
      value={value ?? ''}
      onChange={(e) => onChange(e.target.value || null)}
      className={`h-8 rounded-lg border border-line2 bg-[#0b0c0b] px-2 font-mono text-[11.5px] tracking-[0.02em] text-fg focus:border-signal focus:outline-none ${className}`}
    >
      <option value="">{placeholder}</option>
      {/* Chat pickers: embedding-only models cannot chat (a stale selection stays visible). */}
      {models.filter((m) => !m.is_embedding || m.id === value).map((m) => (
        <option key={m.id} value={m.id}>
          {m.display_name}
          {m.has_vision ? ' · vision' : ''}
        </option>
      ))}
    </select>
  )
}

export function Slider({
  label,
  value,
  min,
  max,
  step,
  onChange,
  format
}: {
  label: string
  value: number
  min: number
  max: number
  step: number
  onChange: (v: number) => void
  format?: (v: number) => string
}) {
  return (
    <label className="block">
      <div className="mb-1 flex items-baseline justify-between font-mono text-[11px]">
        <span className="uppercase tracking-[0.08em] text-mute">{label}</span>
        <span className="tabular-nums text-fg">{format ? format(value) : value}</span>
      </div>
      <input
        type="range"
        className="range-tick w-full"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
      />
    </label>
  )
}

/** On/off switch (`role=switch`); `label` is its accessible name and tooltip. */
export function Switch({ on, disabled, label, onChange }: { on: boolean; disabled?: boolean; label?: string; onChange: (on: boolean) => void }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={() => onChange(!on)}
      className={`relative h-5 w-9 shrink-0 rounded-full border transition-colors disabled:opacity-60 ${
        on ? 'border-live bg-live' : 'border-line2 bg-tile2'
      }`}
    >
      <span className={`absolute top-[2px] h-3.5 w-3.5 rounded-full transition-all ${on ? 'left-[18px] bg-[#090a09]' : 'left-[2px] bg-mute'}`} />
    </button>
  )
}

export function inputClass(extra = ''): string {
  return `rounded-[10px] border border-line2 bg-[#0b0c0b] px-3 py-1.5 text-[13px] text-fg placeholder:text-mute focus:border-signal focus:outline-none ${extra}`
}

/** One-line cause for a model load failure; the full daemon message stays under DETAILS. */
export function loadErrorHeadline(error: string): string {
  if (/MLX engine not installed/i.test(error)) return 'MLX engine not installed — install it in Settings → MLX'
  // Checked before "crashed": an out-of-memory failure also ends the server.
  if (/out of GPU memory|not enough GPU memory|of GPU memory \(budget/i.test(error))
    return 'Out of GPU memory — lower the context length'
  if (/LoRA adapter|general\.type.*adapter/i.test(error)) return 'This is a LoRA adapter, not a standalone model'
  if (/unknown (model )?architecture|unsupported model architecture|invalid magic|failed to load model/i.test(error))
    return 'This model format is not supported by the engine'
  if (/exited unexpectedly|exited during load|signal/i.test(error)) return 'The model server crashed'
  if (/did not become ready/i.test(error)) return 'The model took too long to load'
  return 'This model could not be loaded'
}

/** Friendly rendering of model-server load errors. */
export function LoadError({ error, modelId }: { error: string | null; modelId?: string }) {
  if (!error) return null
  return (
    <div className="rounded-lg border border-fault/30 bg-fault/5 px-3 py-2 text-xs text-fault">
      <div className="flex items-center gap-3">
        <span className="font-medium">{loadErrorHeadline(error)}</span>
        {modelId && <ViewLogsLink modelId={modelId} className="ml-auto" />}
      </div>
      <details className="mt-1">
        <summary className="cursor-pointer font-mono text-[10.5px] tracking-[0.08em] text-fault/80">DETAILS</summary>
        <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap font-mono text-[11px] text-fault/80">{error}</pre>
      </details>
    </div>
  )
}

/**
 * Two-thumb slider over discrete stops. `labels` has one entry per stop (empty for unlabeled
 * stops); clicking a label moves the nearest thumb there.
 */
export function RangeSlider({
  label,
  labels,
  value,
  onChange
}: {
  label: string
  labels: string[]
  value: [number, number]
  onChange: (v: [number, number]) => void
}) {
  const max = labels.length - 1
  const [lo, hi] = value
  // Thumb centers: a 12px thumb travels 100% - 12px of the track.
  const at = (i: number) => `calc(6px + ${i / max} * (100% - 12px))`
  function moveTo(i: number) {
    if (i <= lo) onChange([i, hi])
    else if (i >= hi) onChange([lo, i])
    else if (i - lo < hi - i) onChange([i, hi])
    else onChange([lo, i])
  }
  return (
    <div>
      <div className="relative mb-1.5 h-3.5">
        {labels.map((text, i) =>
          text ? (
            <button
              key={i}
              type="button"
              onClick={() => moveTo(i)}
              className={`absolute top-0 whitespace-nowrap font-mono text-[9.5px] tabular-nums transition-colors hover:text-fg ${
                i >= lo && i <= hi ? 'text-[#b4b6af]' : 'text-dim'
              }`}
              style={{ left: at(i), transform: `translateX(${i === 0 ? '-6px' : i === max ? 'calc(-100% + 6px)' : '-50%'})` }}
            >
              {text}
            </button>
          ) : null
        )}
      </div>
      <div className="relative h-3.5">
        <div className="range-dual-track absolute inset-x-0 top-0" />
        <div
          className="absolute top-[5px] h-[3px] rounded-full bg-signal/60"
          style={{ left: at(lo), width: `calc(${(hi - lo) / max} * (100% - 12px))` }}
        />
        <input
          type="range"
          className="range-dual"
          aria-label={`${label} minimum`}
          min={0}
          max={max}
          step={1}
          value={lo}
          onChange={(e) => onChange([Math.min(Number(e.target.value), hi), hi])}
          style={{ zIndex: lo === max ? 3 : 1 }}
        />
        <input
          type="range"
          className="range-dual"
          aria-label={`${label} maximum`}
          min={0}
          max={max}
          step={1}
          value={hi}
          onChange={(e) => onChange([lo, Math.max(Number(e.target.value), lo)])}
          style={{ zIndex: 2 }}
        />
      </div>
    </div>
  )
}
