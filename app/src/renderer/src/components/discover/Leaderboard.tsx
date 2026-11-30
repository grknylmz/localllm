import { paramQuery } from '../../lib/catalog'
import { formatParams, formatTps } from '../../lib/format'
import type { Benchmark, LeaderboardEntry, ModelFormat, Source } from '../../types'
import { Icon } from '../Icon'
import { FitBadge } from '../ui'

const SOURCE_LABELS: Record<Source, string> = { hf: 'Hugging Face', ollama: 'Ollama', modelscope: 'ModelScope' }

/** Benchmark ranking of base models, limited to the parameter range (and to models that fit this
 *  Mac when `fits`); picking one searches for builds of it. */
export function Leaderboard({
  entries,
  bench,
  range,
  fits,
  format,
  source,
  onPick
}: {
  entries: LeaderboardEntry[]
  bench: Benchmark
  range: [number, number]
  fits: boolean
  format: ModelFormat
  source: Source
  onPick: (e: LeaderboardEntry) => void
}) {
  const { params_min, params_max } = paramQuery(range)
  const shown = entries.filter((e) => {
    if (fits && e.fit === 'toolarge') return false
    if (params_min == null && params_max == null) return true
    if (e.params == null) return false
    return (params_min == null || e.params >= params_min * 1e9) && (params_max == null || e.params <= params_max * 1e9)
  })
  const top = Math.max(...shown.map((e) => e.value), 0)

  return (
    <>
      {shown.length === 0 && (
        <div className="px-3 py-4 text-[13px] text-mute">
          No {bench.label} entries in this size range{fits ? ' that fit this Mac' : ''}.
        </div>
      )}
      <ul className="flex flex-col gap-0.5">
        {shown.map((e) => (
          <li key={e.model_id}>
            <button
              data-n={String(e.rank).padStart(2, '0')}
              onClick={() => onPick(e)}
              className="flex w-full items-start gap-3 rounded-xl px-3 py-2.5 text-left transition-colors before:w-6 before:shrink-0 before:pt-[3px] before:font-mono before:text-[10px] before:tabular-nums before:text-dim before:content-[attr(data-n)] hover:bg-tile2"
            >
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span className="truncate text-[14px] text-fg">{e.name}</span>
                  {e.verified && (
                    <span title="Verified" className="text-live">
                      <Icon name="check" className="h-3.5 w-3.5" />
                    </span>
                  )}
                </div>
                <div className="mt-0.5 truncate font-mono text-[10.5px] tracking-[0.02em] text-mute">{e.author}</div>
                <div className="mt-1.5 flex items-center gap-2">
                  <div className="relative h-1.5 max-w-[240px] flex-1 overflow-hidden rounded-full bg-[#1c1e1b]">
                    <i className="absolute inset-y-0 left-0 rounded-full bg-live" style={{ width: `${top > 0 ? (e.value / top) * 100 : 0}%` }} />
                  </div>
                  <span className="font-mono text-[11px] tabular-nums text-fg">{e.value}</span>
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-3 pt-[3px] font-mono text-[10.5px] tabular-nums text-mute">
                <span>
                  {formatParams(e.params)}
                  {e.active_params != null ? ` · A${formatParams(e.active_params)}` : ''}
                </span>
                {e.est_tps != null && <span title="Estimated decode speed on this Mac at 4-bit">{formatTps(e.est_tps)}</span>}
                {e.fit && <FitBadge fit={e.fit} />}
              </div>
            </button>
          </li>
        ))}
      </ul>
      <div className="px-3 py-3 text-[11px] text-dim">
        Base models; pick one to search {SOURCE_LABELS[source]} for {format === 'mlx' ? 'MLX' : 'GGUF'} builds.
      </div>
    </>
  )
}
