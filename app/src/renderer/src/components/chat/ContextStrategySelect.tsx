import type { ContextStrategy } from '../../types'
import { inputClass } from '../ui'

const OPTIONS: { value: ContextStrategy; label: string; hint: string }[] = [
  { value: 'truncate', label: 'Truncate oldest', hint: 'Leave out the oldest messages until the chat fits the context window' },
  { value: 'summarize', label: 'Summarize oldest', hint: 'Replace the oldest messages with a summary written by the model (cached)' },
  { value: 'off', label: 'Off', hint: 'Send the whole history; replies fail once it no longer fits' }
]

/** Chat setting: what happens when the history outgrows the model's context window. */
export function ContextStrategySelect({
  value,
  onChange
}: {
  value: ContextStrategy | undefined
  onChange: (v: ContextStrategy) => void
}) {
  const current = OPTIONS.find((o) => o.value === value) ?? OPTIONS[0]
  return (
    <label className="block">
      <div className="mb-1.5 font-mono text-[11px] uppercase tracking-[0.08em] text-mute">Context overflow</div>
      <select
        className={inputClass('w-full font-mono text-[12px]')}
        value={current.value}
        title={current.hint}
        onChange={(e) => onChange(e.target.value as ContextStrategy)}
      >
        {OPTIONS.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
      <div className="mt-1 text-[11px] leading-snug text-dim">{current.hint}</div>
    </label>
  )
}
