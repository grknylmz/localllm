import type { ReactNode } from 'react'
import { ACTIVE_CHIP, INACTIVE_CHIP, PARAM_LABELS, PARAM_LAST, PARAM_STOPS, TASK_ICONS } from '../../lib/catalog'
import { formatBytes, formatParams } from '../../lib/format'
import { useGpuUsage, useSystem } from '../../lib/hooks'
import type { Benchmark, CatalogFilters, CatalogTask, ModelFormat, Source } from '../../types'
import { Icon } from '../Icon'
import { RangeSlider } from '../ui'

/** Runtime filter: one of the formats, or both. */
export type Runtime = ModelFormat | 'any'

const RUNTIMES: { id: ModelFormat; label: string; title: string }[] = [
  { id: 'gguf', label: 'GGUF', title: 'llama.cpp' },
  { id: 'mlx', label: 'MLX', title: 'mlx_lm · Apple Silicon' }
]

const CHIP = 'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 font-mono text-[10.5px] tracking-[0.02em] transition-colors disabled:cursor-not-allowed disabled:opacity-40'

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="border-t border-dashed border-[#22251f] pt-3">
      <div className="hud-label mb-2">{title}</div>
      {children}
    </section>
  )
}

/** The "Any" chip that clears a section's filter. */
function AnyChip({ on, onClick, title }: { on: boolean; onClick: () => void; title: string }) {
  return (
    <button type="button" title={title} onClick={onClick} className={`${CHIP} ${on ? ACTIVE_CHIP : INACTIVE_CHIP}`}>
      Any
    </button>
  )
}

function rangeText([lo, hi]: [number, number]): string {
  if (lo === 0 && hi === PARAM_LAST) return 'Any size'
  const lower = lo === 0 ? '<1B' : `${PARAM_STOPS[lo]}B`
  const upper = hi === PARAM_LAST ? '>500B' : `${PARAM_STOPS[hi]}B`
  return lo === hi ? lower : `${lower} – ${upper}`
}

export interface FilterSidebarProps {
  className?: string
  filters: CatalogFilters | undefined
  source: Source
  /** The user's runtime choice (shown selected). */
  runtime: Runtime
  /** MLX can be searched (Apple Silicon and a source with MLX builds). */
  mlxAvailable: boolean
  onRuntime: (r: Runtime) => void
  /** Task filters for the runtime in effect. */
  tasks: CatalogTask[]
  task: string
  onTask: (t: string) => void
  paramRange: [number, number]
  onParamRange: (r: [number, number]) => void
  /** Only models that fit the GPU budget at a usable quantization. */
  fits: boolean
  onFits: (on: boolean) => void
  bench: string
  onBench: (b: string) => void
  rankMode: boolean
  onRankMode: (on: boolean) => void
  /** Author filters for the runtime in effect ('' = any); empty when the source has none. */
  authors: string[]
  author: string
  onAuthor: (a: string) => void
  /** Number of filters that differ from their defaults. */
  changed: number
  onReset: () => void
}

export function FilterSidebar(p: FilterSidebarProps) {
  const system = useSystem()
  const { budget } = useGpuUsage()
  const fitsMax = p.filters?.fits_max_params ?? null
  const anySize = p.paramRange[0] === 0 && p.paramRange[1] === PARAM_LAST
  const bw = p.filters?.memory_bandwidth_gbps
  const groups = new Map<string, Benchmark[]>()
  for (const b of p.filters?.benchmarks ?? []) groups.set(b.group, [...(groups.get(b.group) ?? []), b])

  return (
    <div className={`tile min-h-0 flex-col gap-3 overflow-y-auto p-4 ${p.className ?? 'flex'}`}>
      <div className="flex items-center">
        <span className="font-mono text-[11px] tracking-[0.04em] text-fg">Filters</span>
        <button
          type="button"
          data-reset-filters
          onClick={p.onReset}
          title={p.changed ? 'Set every filter back to Any' : 'Every filter is already Any'}
          className={`ml-auto inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 font-mono text-[10.5px] transition-colors ${
            p.changed ? 'border-signal/50 text-signal hover:bg-signal/10' : 'border-line2 text-mute hover:text-fg'
          }`}
        >
          <Icon name="refresh" className="h-3 w-3" />
          Reset{p.changed ? ` ${p.changed}` : ''}
        </button>
      </div>

      <Section title="Runtime">
        <div className="flex flex-wrap gap-1.5">
          <AnyChip on={p.runtime === 'any'} onClick={() => p.onRuntime('any')} title="GGUF and MLX builds together" />
          {RUNTIMES.map((r) => {
            const disabled = r.id === 'mlx' && !p.mlxAvailable
            return (
              <button
                key={r.id}
                type="button"
                title={disabled ? (p.source === 'ollama' ? 'Ollama has GGUF builds only' : 'MLX needs Apple Silicon') : r.title}
                disabled={disabled}
                onClick={() => p.onRuntime(p.runtime === r.id ? 'any' : r.id)}
                className={`${CHIP} ${p.runtime === r.id ? ACTIVE_CHIP : INACTIVE_CHIP}`}
              >
                {r.label}
              </button>
            )
          })}
        </div>
      </Section>

      {p.tasks.length > 0 && (
        <Section title="Tasks">
          <div className="flex flex-wrap gap-1.5">
            <AnyChip on={p.task === ''} onClick={() => p.onTask('')} title="Every task this app can run" />
            {p.tasks.map((t) => {
              const on = p.task === t.id
              return (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => p.onTask(on ? '' : t.id)}
                  className={`${CHIP} ${on ? ACTIVE_CHIP : INACTIVE_CHIP}`}
                >
                  <Icon name={TASK_ICONS[t.id] ?? 'sparkle'} className="h-3 w-3" />
                  {t.label}
                </button>
              )
            })}
          </div>
        </Section>
      )}

      <Section title="Parameters">
        <div className="mb-2.5 flex flex-wrap gap-1.5">
          <AnyChip on={anySize} onClick={() => p.onParamRange([0, PARAM_LAST])} title="Any parameter count" />
        </div>
        <RangeSlider label="Parameters" labels={PARAM_LABELS} value={p.paramRange} onChange={p.onParamRange} />
        <div className="mt-2 font-mono text-[11px] tabular-nums text-[#b4b6af]">{rangeText(p.paramRange)}</div>
      </Section>

      <Section title="Hardware">
        <div className="mb-2 font-mono text-[10.5px] leading-relaxed text-mute">
          {[system.data?.chip, bw != null ? `${Math.round(bw)} GB/s` : null, budget > 0 ? `GPU ${formatBytes(budget)}` : null]
            .filter(Boolean)
            .join(' · ')}
        </div>
        <div className="flex flex-wrap gap-1.5">
          <AnyChip on={!p.fits} onClick={() => p.onFits(false)} title="Include models too large for this Mac" />
          <button
            type="button"
            disabled={fitsMax == null}
            title={`Models that fit the GPU budget at ~4-bit or a good 3-bit quant (up to ~${formatParams(fitsMax)} on the GPU; Engram tables stay in RAM)`}
            onClick={() => p.onFits(!p.fits)}
            className={`${CHIP} ${p.fits ? ACTIVE_CHIP : INACTIVE_CHIP}`}
          >
            <Icon name="cpu" className="h-3 w-3" />
            Fits my Mac
          </button>
        </div>
      </Section>

      <Section title="Benchmark">
        <select
          aria-label="Benchmark"
          value={p.bench}
          onChange={(e) => {
            p.onBench(e.target.value)
            if (!e.target.value) p.onRankMode(false)
          }}
          className="w-full cursor-pointer rounded-full border border-line2 bg-transparent px-2.5 py-0.5 font-mono text-[10.5px] tracking-[0.02em] text-[#b4b6af] hover:border-[#4a4e46] hover:text-fg focus:border-signal/50 focus:outline-none"
        >
          <option value="" className="bg-tile text-fg">
            Any (no scores)
          </option>
          {[...groups].map(([group, benches]) => (
            <optgroup key={group} label={group} className="bg-tile text-mute">
              {benches.map((b) => (
                <option key={b.id} value={b.id} className="bg-tile text-fg">
                  {b.label}
                </option>
              ))}
            </optgroup>
          ))}
        </select>
        <button
          type="button"
          disabled={!p.bench}
          onClick={() => p.onRankMode(!p.rankMode)}
          className={`${CHIP} mt-2 ${p.rankMode && p.bench ? ACTIVE_CHIP : INACTIVE_CHIP}`}
        >
          <Icon name="star" className="h-3 w-3" />
          Rank by score
        </button>
        <div className="mt-2 text-[11px] leading-snug text-dim">Scores from Hugging Face benchmark leaderboards.</div>
      </Section>

      {p.authors.length > 0 && (
        <Section title="Author">
          <div className="flex flex-wrap gap-1.5">
            <AnyChip on={p.author === ''} onClick={() => p.onAuthor('')} title="Any uploader" />
            {p.authors.map((a) => (
              <button
                key={a}
                type="button"
                onClick={() => p.onAuthor(p.author === a ? '' : a)}
                className={`${CHIP} ${p.author === a ? ACTIVE_CHIP : INACTIVE_CHIP}`}
              >
                {a}
              </button>
            ))}
          </div>
        </Section>
      )}
    </div>
  )
}
