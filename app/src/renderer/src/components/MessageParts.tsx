import { useState } from 'react'
import type { Stats } from '../types'
import { Icon } from './Icon'

/**
 * Collapsible reasoning pill: `Thinking · 4.2s · 1,284 chars ⌄`. `seconds` is shown when known
 * (measured while streaming); `active` pulses the label while the model is still reasoning.
 */
export function ThinkingBlock({ text, active, seconds }: { text: string; active: boolean; seconds?: number | null }) {
  const [open, setOpen] = useState(false)
  return (
    <div className="mb-3">
      <button
        className="inline-flex items-center gap-2 rounded-full bg-white/[0.04] py-1 pl-2.5 pr-2 text-left text-[12.5px] text-mute transition-colors hover:bg-white/[0.07] hover:text-fg"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
      >
        <Icon name="brain" className={`h-3.5 w-3.5 ${active ? 'animate-pulse text-live' : ''}`} />
        <span className={active ? 'text-fg' : ''}>{active ? 'Thinking…' : 'Thinking'}</span>
        {seconds != null && <span className="tabular-nums">· {seconds.toFixed(1)}s</span>}
        <span className="tabular-nums text-dim">· {text.length.toLocaleString()} chars</span>
        <Icon name="chevd" className={`h-3.5 w-3.5 transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      {open && (
        <div className="mt-2 max-h-80 overflow-y-auto whitespace-pre-wrap border-l-2 border-white/[0.08] py-1 pl-3.5 text-[13px] leading-relaxed text-mute">
          {text}
        </div>
      )}
    </div>
  )
}

export function StatsLine({ stats, showTtft = false }: { stats: Stats; showTtft?: boolean }) {
  return (
    <div className="flex flex-wrap items-center gap-x-2 font-mono text-[10.5px] tracking-[0.04em] tabular-nums text-mute">
      <span>{stats.tokens_per_sec.toFixed(1)} tok/s</span>
      <span className="text-dim">·</span>
      <span>{stats.tokens.toLocaleString()} tokens</span>
      {(showTtft || stats.ttft_ms > 0) && (
        <>
          <span className="text-dim">·</span>
          <span>TTFT {(stats.ttft_ms / 1000).toFixed(2)}s</span>
        </>
      )}
    </div>
  )
}
