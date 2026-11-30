import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useRef, useState } from 'react'
import { api, errorMessage } from '../api'
import { formatBytes, formatCtx } from '../lib/format'
import { memoryAt, useDismiss, usePlacement } from '../lib/hooks'
import type { Model } from '../types'
import { Icon } from './Icon'

/** Context sizes offered as presets: powers of two from 2k up to the model's maximum. */
function presets(ctxMax: number): number[] {
  const out: number[] = []
  for (let c = 2048; c <= ctxMax; c *= 2) out.push(c)
  if (out[out.length - 1] !== ctxMax) out.push(ctxMax)
  return out
}

/**
 * Inline `CTX 32K` control of the chat's model line; opens a menu (above or below, where it fits)
 * to change the context window in place. Sizes that cannot fit the GPU budget are disabled; "Max
 * that fits" uses the daemon's estimate.
 */
export function ContextControl({ model }: { model: Model }) {
  const qc = useQueryClient()
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  useDismiss(ref, open, () => setOpen(false))
  const placement = usePlacement(ref, open)
  const ctxMax = Math.max(model.ctx_max ?? model.load_ctx, 2048)
  const fit = model.max_ctx_fit
  const tooBig = fit != null && model.load_ctx > fit

  const apply = useMutation({
    mutationFn: (ctx: number) => api.patch<Model>(`/api/models/${model.id}`, { load_ctx: ctx }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['models'] })
      setOpen(false)
    }
  })

  const options = presets(ctxMax)
  if (fit != null && fit >= 2048 && !options.includes(fit)) options.push(fit)
  options.sort((a, b) => a - b)

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        title="Context length"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className={`inline-flex h-7 items-center gap-1 rounded-lg px-2 font-mono text-[10.5px] tracking-[0.08em] transition-colors hover:bg-white/[0.05] ${
          tooBig ? 'text-fault' : open ? 'bg-white/[0.07] text-fg' : 'text-[#b4b6af] hover:text-fg'
        }`}
      >
        CTX {formatCtx(model.load_ctx).toUpperCase()}
        <Icon name="chevd" className="h-3 w-3 text-mute" />
      </button>
      {open && (
        <div
          role="menu"
          style={{ maxHeight: placement.maxHeight }}
          className={`absolute right-0 z-40 w-64 overflow-y-auto rounded-xl border border-line2 bg-tile p-1.5 shadow-2xl ${
            placement.below ? 'top-full mt-1.5' : 'bottom-full mb-1.5'
          }`}
        >
          <div className="px-2 pb-1.5 pt-1 font-mono text-[10px] tracking-[0.08em] text-mute">
            CONTEXT WINDOW{model.loaded ? ' · applying reloads the model' : ''}
          </div>
          {fit != null && fit >= 2048 && (
            <button
              role="menuitem"
              disabled={apply.isPending || fit === model.load_ctx}
              onClick={() => apply.mutate(fit)}
              className="mb-1 flex w-full items-center justify-between rounded-lg border border-signal/40 bg-signal/10 px-2 py-1.5 text-left font-mono text-[11px] text-signal hover:bg-signal/15 disabled:opacity-50"
            >
              <span>Max that fits</span>
              <span>{formatCtx(fit)}</span>
            </button>
          )}
          <div className="max-h-64 overflow-y-auto">
            {options.map((c) => {
              const over = fit != null && c > fit
              const current = c === model.load_ctx
              const total = model.memory_base_bytes != null || model.kv_bytes_per_token ? memoryAt(model, c).total : null
              return (
                <button
                  key={c}
                  role="menuitemradio"
                  aria-checked={current}
                  disabled={over || current || apply.isPending}
                  onClick={() => apply.mutate(c)}
                  title={over ? 'Does not fit in GPU memory' : undefined}
                  className={`flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-left font-mono text-[11px] ${
                    current ? 'bg-line text-fg' : over ? 'cursor-not-allowed text-dim' : 'text-[#b4b6af] hover:bg-line hover:text-fg'
                  }`}
                >
                  <span className="flex items-center gap-1.5">
                    {current ? <Icon name="check" className="h-3 w-3" /> : <span className="w-3" />}
                    {formatCtx(c)}
                    {c === ctxMax && <span className="text-mute">max</span>}
                  </span>
                  <span className={over ? 'text-fault/70' : 'text-mute'}>
                    {over ? 'too large' : total != null ? `≈ ${formatBytes(total)}` : ''}
                  </span>
                </button>
              )
            })}
          </div>
          {apply.isPending && <div className="px-2 pt-1.5 font-mono text-[10px] text-mute">Applying…</div>}
          {apply.isError && <div className="px-2 pt-1.5 text-[11px] text-fault">{errorMessage(apply.error)}</div>}
          {tooBig && (
            <div className="px-2 pt-1.5 text-[11px] text-fault">
              Current context ({formatCtx(model.load_ctx)}) does not fit in GPU memory; pick a smaller one.
            </div>
          )}
        </div>
      )}
    </div>
  )
}
