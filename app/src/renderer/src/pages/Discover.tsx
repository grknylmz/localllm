import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query'
import { useMemo, useState } from 'react'
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom'
import { api, errorCode, errorMessage } from '../api'
import { FilterSidebar, type Runtime } from '../components/discover/FilterSidebar'
import { Leaderboard } from '../components/discover/Leaderboard'
import { Icon } from '../components/Icon'
import { PageHeader } from '../components/Page'
import { useMlxStatus } from '../components/settings/MlxSection'
import { StackBar } from '../components/telemetry'
import { Badge, BigNum, Button, ErrorText, FitBadge, Led, Spinner, TileLabel } from '../components/ui'
import {
  ACTIVE_CHIP,
  PARAM_LAST,
  paramQuery,
  scoreFor,
  scoreIndex,
  uniqueItems,
  useCatalogFilters,
  useLeaderboard
} from '../lib/catalog'
import { formatBytes, formatCount, formatCtx, formatDate, formatParams, formatTps } from '../lib/format'
import { useDebounced, useGpuUsage, useHfToken, useLocalCopies, variantKey } from '../lib/hooks'
import type { CatalogDetail, CatalogItem, CatalogSorts, CatalogTask, Download, Fit, ModelFormat, SearchPage, Source, Variant } from '../types'

const SOURCES: { id: Source; label: string }[] = [
  { id: 'hf', label: 'Hugging Face' },
  { id: 'ollama', label: 'Ollama' },
  { id: 'modelscope', label: 'ModelScope' }
]

/** Fill color per fit verdict: lime fits, orange tight, red too large. */
const FIT_FILL: Record<Fit, string> = {
  fits: 'bg-live',
  tight: 'bg-signal',
  toolarge: 'bg-fault'
}

/** Share of the GPU budget a "fits" model may take (the daemon's `fit::FITS_SHARE`). */
const FITS_SHARE = 0.9

const FORMAT_KEY = 'discover.format'
const FILTERS_KEY = 'discover.filters'
const FULL_RANGE: [number, number] = [0, PARAM_LAST]
const DEFAULT_BENCH = 'swe-bench-verified'
/** Uploaders offered as Hugging Face author filters, per runtime. */
const GGUF_AUTHORS = ['unsloth', 'bartowski', 'lmstudio-community', 'ggml-org']
const MLX_AUTHORS = ['mlx-community', 'lmstudio-community']
const TPS_TITLE = 'Estimated decode speed on this Mac from memory bandwidth; real speed varies with context and runtime'

/** Last runtime the user picked; Any until they pick one. */
function storedRuntime(): Runtime {
  const v = localStorage.getItem(FORMAT_KEY)
  return v === 'mlx' || v === 'gguf' ? v : 'any'
}

function detailKey(source: string, id: string, format: ModelFormat) {
  return ['catalog-detail', source, id, format] as const
}

function fetchDetail(source: string, id: string, format: ModelFormat) {
  const params = new URLSearchParams({ source, id })
  if (format === 'mlx') params.set('format', 'mlx')
  return api.get<CatalogDetail>(`/api/catalog/detail?${params}`)
}

/** Shows a vision badge once the item's detail has been loaded into the cache. */
function VisionBadge({ source, id, format }: { source: string; id: string; format: ModelFormat }) {
  const { data } = useQuery({
    queryKey: detailKey(source, id, format),
    queryFn: () => fetchDetail(source, id, format),
    enabled: false
  })
  return data?.has_vision ? <Badge color="sky">Vision</Badge> : null
}

/** "Downloaded" / "Downloading" badges for a repo with variants in the library or in flight. */
function LocalBadges({ source, id }: { source: string; id: string }) {
  const local = useLocalCopies().repos.get(`${source}\n${id}`)
  if (!local) return null
  const n = local.installed
  return (
    <>
      {n > 0 && (
        <Badge color="live" title={`${n} variant${n === 1 ? '' : 's'} in your library`}>
          <Icon name="check" className="h-3 w-3" />
          Downloaded{n > 1 ? ` ×${n}` : ''}
        </Badge>
      )}
      {local.downloading > 0 && (
        <Badge color="signal" title="Download in progress">
          <Icon name="download" className="h-3 w-3" />
          Downloading
        </Badge>
      )}
    </>
  )
}

export default function DiscoverPage() {
  const [source, setSource] = useState<Source>('hf')
  const [q, setQ] = useState('')
  const [author, setAuthor] = useState('')
  const [runtime, setRuntimeState] = useState<Runtime>(storedRuntime)
  const [task, setTask] = useState('')
  const [paramRange, setParamRange] = useState<[number, number]>(FULL_RANGE)
  const [fits, setFits] = useState(false)
  const [bench, setBench] = useState(DEFAULT_BENCH)
  const [rankMode, setRankMode] = useState(false)
  const [filtersOpen, setFiltersOpen] = useState(() => localStorage.getItem(FILTERS_KEY) !== '0')
  const [selected, setSelected] = useState<CatalogItem | null>(null)
  // Deep links (`#/discover?q=…&source=…`, e.g. from the ⌘K palette) show that query with every
  // filter at Any (for this visit; the saved runtime choice is kept for later visits). Each
  // navigation applies, so following the same link again after editing the query re-runs it.
  const [params] = useSearchParams()
  const location = useLocation()
  const paramQ = params.get('q')
  const paramSource = params.get('source')
  const linkKey = paramQ != null || paramSource != null ? location.key : null
  const [appliedLink, setAppliedLink] = useState<string | null>(null)
  if (linkKey !== appliedLink) {
    setAppliedLink(linkKey)
    if (linkKey != null) {
      const linked = SOURCES.find((s) => s.id === paramSource)
      if (linked) setSource(linked.id)
      if (paramQ != null) setQ(paramQ)
      setRuntimeState('any')
      setTask('')
      setParamRange(FULL_RANGE)
      setFits(false)
      setAuthor('')
      setRankMode(false)
      setSelected(null)
    }
  }
  const debouncedQ = useDebounced(q.trim(), 400)
  const mlx = useMlxStatus()
  const mlxAvailable = (mlx.data?.supported ?? false) && source !== 'ollama'
  // What the search uses: MLX falls back to GGUF where it is unavailable; Any is GGUF on Ollama.
  const effectiveRuntime: Runtime = runtime !== 'gguf' && !mlxAvailable ? 'gguf' : runtime
  // What the sidebar shows: a saved MLX choice reads as GGUF where MLX is unavailable.
  const shownRuntime: Runtime = runtime === 'mlx' && !mlxAvailable ? 'gguf' : runtime
  const scoreFormat = effectiveRuntime === 'mlx' ? 'mlx' : 'gguf'
  const { used, budget } = useGpuUsage()

  const filters = useCatalogFilters()
  const taskOptions = useMemo(() => {
    const bySource = filters.data?.tasks[source] ?? {}
    const lists = effectiveRuntime === 'any' ? [bySource.gguf ?? [], bySource.mlx ?? []] : [bySource[effectiveRuntime] ?? []]
    const out: CatalogTask[] = []
    for (const t of lists.flat()) if (!out.some((o) => o.id === t.id)) out.push(t)
    return out
  }, [filters.data, source, effectiveRuntime])
  const effectiveTask = taskOptions.some((t) => t.id === task) ? task : ''
  const authorOptions =
    source !== 'hf'
      ? []
      : effectiveRuntime === 'gguf'
        ? GGUF_AUTHORS
        : effectiveRuntime === 'mlx'
          ? MLX_AUTHORS
          : [...new Set([...GGUF_AUTHORS, ...MLX_AUTHORS])]
  const effectiveAuthor = authorOptions.includes(author) ? author : ''
  const taskLabels = useMemo(() => {
    const m = new Map<string, string>()
    for (const byFormat of Object.values(filters.data?.tasks ?? {}))
      for (const list of Object.values(byFormat)) for (const t of list ?? []) m.set(t.id, t.label)
    return m
  }, [filters.data])
  const rangeSet = paramRange[0] !== 0 || paramRange[1] !== PARAM_LAST
  const activeFilters = [shownRuntime !== 'any', effectiveTask !== '', rangeSet, fits, effectiveAuthor !== '', rankMode].filter(
    Boolean
  ).length

  const benchmark = filters.data?.benchmarks.find((b) => b.id === bench)
  const leaderboard = useLeaderboard(bench, scoreFormat)
  const scores = useMemo(() => scoreIndex(leaderboard.data), [leaderboard.data])
  const ranking = rankMode && benchmark != null

  function setRuntime(r: Runtime) {
    if (r === runtime) return
    if (r === 'any') localStorage.removeItem(FORMAT_KEY)
    else localStorage.setItem(FORMAT_KEY, r)
    setRuntimeState(r)
    setSelected(null)
  }

  function resetFilters() {
    setRuntime('any')
    setTask('')
    setParamRange(FULL_RANGE)
    setFits(false)
    setAuthor('')
    setBench(DEFAULT_BENCH)
    setRankMode(false)
  }

  function toggleFilters() {
    localStorage.setItem(FILTERS_KEY, filtersOpen ? '0' : '1')
    setFiltersOpen(!filtersOpen)
  }

  const sorts = useQuery({
    queryKey: ['catalog-sorts'],
    queryFn: () => api.get<CatalogSorts>('/api/catalog/sorts'),
    staleTime: Infinity
  })
  // Chosen sort per source; '' means the provider default (first option), resolved by the daemon.
  const [sortBySource, setSortBySource] = useState<Partial<Record<Source, string>>>({})
  const sortOptions = sorts.data?.[source] ?? []
  const sort = sortBySource[source] ?? ''

  const search = useInfiniteQuery({
    queryKey: ['catalog-search', source, debouncedQ, effectiveAuthor, sort, effectiveRuntime, effectiveTask, paramRange[0], paramRange[1], fits],
    queryFn: ({ pageParam }) => {
      const params = new URLSearchParams({ source, q: debouncedQ, page: String(pageParam) })
      if (effectiveAuthor) params.set('author', effectiveAuthor)
      if (sort) params.set('sort', sort)
      if (effectiveRuntime !== 'gguf') params.set('format', effectiveRuntime)
      if (effectiveTask) params.set('task', effectiveTask)
      const { params_min, params_max } = paramQuery(paramRange)
      if (params_min != null) params.set('params_min', String(params_min))
      if (params_max != null) params.set('params_max', String(params_max))
      if (fits) params.set('fits', 'true')
      return api.get<SearchPage>(`/api/catalog/search?${params}`)
    },
    initialPageParam: 0,
    getNextPageParam: (last) => last.next_page ?? undefined,
    // Wait for the MLX probe so the first search uses the right runtime.
    enabled: !mlx.isPending,
    staleTime: 60_000
  })

  const items = uniqueItems(search.data?.pages)

  const grid = filtersOpen
    ? selected
      ? 'grid-cols-[minmax(0,1fr)_minmax(440px,42%)] xl:grid-cols-[248px_minmax(0,1fr)_minmax(440px,42%)]'
      : 'grid-cols-[248px_minmax(0,1fr)]'
    : selected
      ? 'grid-cols-[minmax(0,1fr)_minmax(440px,42%)]'
      : 'grid-cols-1'

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 px-3.5 pb-3.5 pt-2">
      <PageHeader title="Discover" subtitle="Hugging Face · Ollama · ModelScope">
        {budget > 0 && (
          <span className="hud-label flex items-center gap-2">
            <Led color="live" />
            GPU budget {formatBytes(budget)} · loaded {formatBytes(used)}
          </span>
        )}
      </PageHeader>

      <div className="tile shrink-0 px-5 py-4">
        <div className="flex items-center gap-3.5">
          <span className="font-mono text-[22px] leading-none text-signal">❯</span>
          <input
            className="min-w-0 flex-1 bg-transparent text-[22px] leading-tight tracking-[-0.02em] text-fg caret-signal placeholder:text-dim focus:outline-none"
            placeholder={`Search ${SOURCES.find((s) => s.id === source)!.label}…`}
            value={q}
            onChange={(e) => setQ(e.target.value)}
            autoFocus
          />
          {search.isFetching && <Spinner className="h-3.5 w-3.5" />}
        </div>
        <div className="mt-3.5 flex flex-wrap items-center gap-1.5 border-t border-dashed border-[#22251f] pt-3.5">
          <div className="inline-flex rounded-[10px] border border-line2 p-0.5">
            {SOURCES.map((s) => (
              <button
                key={s.id}
                onClick={() => {
                  setSource(s.id)
                  setSelected(null)
                }}
                className={`rounded-lg border px-3 py-1 font-mono text-[11px] tracking-[0.04em] transition-colors ${
                  source === s.id ? ACTIVE_CHIP : 'border-transparent text-mute hover:text-fg'
                }`}
              >
                {s.label}
              </button>
            ))}
          </div>
          {sortOptions.length > 0 && (
            <label className="ml-auto flex items-center gap-2">
              <span className="hud-label">Sort</span>
              <select
                aria-label="Sort results"
                value={sort || sortOptions[0].id}
                onChange={(e) => setSortBySource((m) => ({ ...m, [source]: e.target.value }))}
                className="cursor-pointer rounded-full border border-line2 bg-transparent px-2.5 py-0.5 font-mono text-[10.5px] tracking-[0.02em] text-[#b4b6af] hover:border-[#4a4e46] hover:text-fg focus:border-signal/50 focus:outline-none"
              >
                {sortOptions.map((o) => (
                  <option key={o.id} value={o.id} className="bg-tile text-fg">
                    {o.label}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>
      </div>

      <div className={`grid min-h-0 flex-1 grid-rows-[minmax(0,1fr)] gap-3 ${grid}`}>
        {filtersOpen && (
          <FilterSidebar
            className={selected ? 'hidden xl:flex' : 'flex'}
            filters={filters.data}
            source={source}
            runtime={shownRuntime}
            mlxAvailable={mlxAvailable}
            onRuntime={setRuntime}
            tasks={taskOptions}
            task={effectiveTask}
            onTask={setTask}
            paramRange={paramRange}
            onParamRange={setParamRange}
            fits={fits}
            onFits={setFits}
            bench={bench}
            onBench={setBench}
            rankMode={rankMode}
            onRankMode={setRankMode}
            authors={authorOptions}
            author={effectiveAuthor}
            onAuthor={setAuthor}
            changed={activeFilters}
            onReset={resetFilters}
          />
        )}
        <div className="tile flex min-h-0 flex-col p-3">
          <TileLabel
            className="px-3 pb-2 pt-1.5"
            icon={
              <button
                onClick={toggleFilters}
                title={filtersOpen ? 'Hide filters' : 'Show filters'}
                className={`mr-1 inline-flex items-center gap-1 rounded-full border px-2 py-px transition-colors ${
                  filtersOpen ? ACTIVE_CHIP : 'border-line2 text-mute hover:text-fg'
                }`}
              >
                <Icon name="more" className="h-3 w-3" />
                Filters{activeFilters > 0 ? ` ${activeFilters}` : ''}
              </button>
            }
            right={
              ranking ? undefined : (
                <>
                  <span>Speed</span>
                  <span>DL</span>
                  <span>Likes</span>
                  <span>Updated</span>
                </>
              )
            }
          >
            {ranking ? (
              <>
                Leaderboard · {benchmark.label} · {leaderboard.data?.length ?? 0}
              </>
            ) : (
              <>
                Results · {items.length}
                {search.hasNextPage ? '+' : ''}
              </>
            )}
          </TileLabel>
          <div className="min-h-0 flex-1 overflow-y-auto">
            {ranking ? (
              <>
                {leaderboard.isPending && (
                  <div className="flex items-center gap-2 px-3 py-4 font-mono text-[12px] text-mute">
                    <Spinner className="h-3.5 w-3.5" /> Loading leaderboard…
                  </div>
                )}
                {leaderboard.isError && (
                  <div className="px-3 py-2">
                    <ErrorText>{errorMessage(leaderboard.error)}</ErrorText>
                  </div>
                )}
                {leaderboard.data && (
                  <Leaderboard
                    entries={leaderboard.data}
                    bench={benchmark}
                    range={paramRange}
                    fits={fits}
                    format={scoreFormat}
                    source={source}
                    onPick={(e) => {
                      setRankMode(false)
                      setQ(e.name)
                      setSelected(null)
                    }}
                  />
                )}
              </>
            ) : (
              <>
                {search.isPending && (
                  <div className="flex items-center gap-2 px-3 py-4 font-mono text-[12px] text-mute">
                    <Spinner className="h-3.5 w-3.5" /> Searching…
                  </div>
                )}
                {search.isError && (
                  <div className="px-3 py-2">
                    <ErrorText>{errorMessage(search.error)}</ErrorText>
                  </div>
                )}
                {!search.isPending && !search.isError && items.length === 0 && (
                  <div className="px-3 py-4 text-[13px] text-mute">
                    {search.hasNextPage ? 'No matches in the results scanned so far.' : 'No models found.'}
                  </div>
                )}
                <ul className="flex flex-col gap-0.5">
                  {items.map((item, i) => {
                    const on = selected?.id === item.id && selected.source === item.source
                    const score = benchmark ? scoreFor(scores, item) : undefined
                    const meta = [
                      item.author,
                      item.task ? (taskLabels.get(item.task) ?? item.task) : null,
                      item.params != null
                        ? `${formatParams(item.params)}${item.active_params != null ? ` · A${formatParams(item.active_params)}` : ''}`
                        : null
                    ].filter(Boolean)
                    return (
                      <li key={`${item.source}:${item.format}:${item.id}`}>
                        <button
                          data-n={String(i + 1).padStart(2, '0')}
                          onClick={() => setSelected(item)}
                          className={`flex w-full items-start gap-3 rounded-xl px-3 py-2.5 text-left transition-colors before:w-6 before:shrink-0 before:pt-[3px] before:font-mono before:text-[10px] before:tabular-nums before:content-[attr(data-n)] ${
                            on
                              ? 'bg-signal/10 shadow-[inset_0_0_0_1px_rgba(255,91,26,0.35)] before:text-signal'
                              : 'before:text-dim hover:bg-tile2'
                          }`}
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-2">
                              <span className={`truncate text-[14px] ${on ? 'text-white' : 'text-fg'}`}>{item.name}</span>
                              {score && benchmark && (
                                <Badge
                                  color="live"
                                  title={`${benchmark.label} · #${score.rank} of ${leaderboard.data?.length ?? 0}`}
                                >
                                  {benchmark.short} {score.value}
                                </Badge>
                              )}
                              {item.gated && (
                                <span title="Gated: requires accepting the license and an HF token" className="text-warn">
                                  <Icon name="lock" className="h-3.5 w-3.5" />
                                </span>
                              )}
                              {item.format === 'mlx' && <Badge color="signal">MLX</Badge>}
                              {(/embed/i.test(item.id) || item.tags.includes('embedding')) && <Badge color="sky">Embedding</Badge>}
                              <VisionBadge source={item.source} id={item.id} format={item.format} />
                              <LocalBadges source={item.source} id={item.id} />
                            </div>
                            <div className="mt-0.5 truncate font-mono text-[10.5px] tracking-[0.02em] text-mute">
                              {meta.join(' · ')}
                            </div>
                            {item.source === 'ollama' && item.tags.length > 0 && (
                              <>
                                {item.tags[0] && (
                                  <div className="mt-1.5 line-clamp-2 text-[12px] leading-snug text-[#a9aba4]">{item.tags[0]}</div>
                                )}
                                {item.tags.length > 1 && (
                                  <div className="mt-1.5 flex flex-wrap gap-1">
                                    {item.tags.slice(1).map((t, j) => (
                                      <span
                                        key={`${j}:${t}`}
                                        className="rounded-md border border-line2 px-1.5 py-px font-mono text-[10px] text-[#b4b6af]"
                                      >
                                        {t}
                                      </span>
                                    ))}
                                  </div>
                                )}
                              </>
                            )}
                          </div>
                          <div className="flex shrink-0 items-center gap-4 pt-[3px] font-mono text-[10.5px] tabular-nums text-mute">
                            {item.est_tps != null && <span title={TPS_TITLE}>{formatTps(item.est_tps)}</span>}
                            <span className="flex items-center gap-1">
                              <Icon name="download" className="h-3 w-3" />
                              {formatCount(item.downloads)}
                            </span>
                            {item.likes != null && (
                              <span className="flex items-center gap-1">
                                <Icon name="heart" className="h-3 w-3" />
                                {formatCount(item.likes)}
                              </span>
                            )}
                            {item.updated && <span>{formatDate(item.updated)}</span>}
                          </div>
                        </button>
                      </li>
                    )
                  })}
                </ul>
                {search.hasNextPage && (
                  <div className="flex justify-center p-3">
                    <Button size="sm" onClick={() => void search.fetchNextPage()} disabled={search.isFetchingNextPage}>
                      {search.isFetchingNextPage ? <Spinner className="h-3 w-3" /> : 'Load more'}
                    </Button>
                  </div>
                )}
              </>
            )}
          </div>
        </div>
        {selected && <DetailDrawer item={selected} onClose={() => setSelected(null)} />}
      </div>
    </div>
  )
}

function Readout({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-[14px] border border-line bg-[#0b0c0b] px-3 py-2.5">
      <div className="hud-label">{label}</div>
      <BigNum value={value} className="mt-1.5 text-[22px]" />
    </div>
  )
}

function DetailDrawer({ item, onClose }: { item: CatalogItem; onClose: () => void }) {
  const detail = useQuery({
    queryKey: detailKey(item.source, item.id, item.format),
    queryFn: () => fetchDetail(item.source, item.id, item.format),
    staleTime: 5 * 60_000
  })
  const d = detail.data
  const sourceLabel = SOURCES.find((s) => s.id === item.source)?.label ?? item.source

  return (
    <aside className="tile flex min-h-0 flex-col">
      <div className="px-5 pt-4">
        <TileLabel
          icon={<Led color="signal" />}
          right={
            <button className="text-mute transition-colors hover:text-fg" onClick={onClose} aria-label="Close">
              <Icon name="x" className="h-4 w-4" />
            </button>
          }
        >
          {sourceLabel} · model card
        </TileLabel>
        <div className="mt-2.5 flex items-center gap-3">
          <h2 className="min-w-0 truncate text-[30px] font-bold leading-tight tracking-[-0.04em] text-white">{item.name}</h2>
          {item.gated && (
            <Badge color="amber" title="Gated: requires accepting the license and an HF token">
              <Icon name="lock" className="h-3 w-3" />
              Gated
            </Badge>
          )}
        </div>
        <div className="mt-0.5 truncate font-mono text-[11px] tracking-[0.02em] text-mute">{item.id}</div>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-5 pb-5 pt-3">
        {detail.isPending && (
          <div className="flex items-center gap-2 font-mono text-[12px] text-mute">
            <Spinner className="h-3.5 w-3.5" /> Loading details…
          </div>
        )}
        {detail.isError && <ErrorText>{errorMessage(detail.error)}</ErrorText>}
        {d && (
          <div className="space-y-4">
            <div className="flex flex-wrap gap-1.5">
              {d.format === 'mlx' && (
                <Badge color="signal" title="Runs on the MLX engine (mlx_lm.server)">
                  MLX
                </Badge>
              )}
              {d.arch && <Badge>{d.arch}</Badge>}
              {d.ctx_max != null && <Badge color="signal">ctx {formatCtx(d.ctx_max)}</Badge>}
              {d.license && <Badge title="License">{d.license}</Badge>}
              {d.has_vision && (
                <Badge color="live">
                  <Icon name="eye" className="h-3 w-3" />
                  Vision
                </Badge>
              )}
              <LocalBadges source={item.source} id={item.id} />
            </div>
            {d.description && (
              <p className="whitespace-pre-line text-[13px] leading-relaxed text-[#a9aba4]">{d.description}</p>
            )}
            {d.unsupported && (
              <div className="flex items-start gap-2 rounded-[10px] border border-fault/40 bg-fault/[0.06] px-3 py-2 text-[12.5px] leading-snug text-fault">
                <Icon name="alert" className="mt-px h-3.5 w-3.5 shrink-0" />
                <span>{d.unsupported}</span>
              </div>
            )}
            {d.variants.length > 0 && (
              <div className="grid grid-cols-3 gap-2">
                <Readout label="Max ctx" value={formatCtx(d.ctx_max)} />
                <Readout
                  label={`Fit here${d.variants.some((v) => v.fit === 'tight') ? ` · +${d.variants.filter((v) => v.fit === 'tight').length} tight` : ''}`}
                  value={`${d.variants.filter((v) => v.fit === 'fits').length}/${d.variants.length}`}
                />
                <Readout label="Smallest" value={formatBytes(Math.min(...d.variants.map((v) => v.size_bytes)))} />
              </div>
            )}
            <VariantsTable detail={d} />
          </div>
        )}
      </div>
    </aside>
  )
}

/** Loaded models plus the focused variant's GPU requirement against the budget, judged with the
 *  Fit column's thresholds (fits within 90%, tight within 100%). */
function FitCheck({ variant, used, budget }: { variant: Variant; used: number; budget: number }) {
  const after = used + variant.required_bytes
  const fit: Fit = after <= budget * FITS_SHARE ? 'fits' : after <= budget ? 'tight' : 'toolarge'
  const verdict = fit === 'fits' ? 'OK' : fit === 'tight' ? 'Tight' : 'Over budget'
  const tone = fit === 'fits' ? 'text-live' : fit === 'tight' ? 'text-signal' : 'text-fault'
  const fill = fit === 'fits' ? 'bg-live shadow-glow-live' : FIT_FILL[fit]
  return (
    <div className="rounded-[14px] border border-line bg-[#0b0c0b] px-3.5 py-3">
      <TileLabel
        right={
          <span className={`tabular-nums ${tone}`}>
            {formatBytes(after)} / {formatBytes(budget)} · {verdict}
          </span>
        }
      >
        Fit check · after load
      </TileLabel>
      <StackBar
        className="mt-2.5 h-6"
        total={Math.max(budget, after)}
        parts={[
          { value: used, className: 'bg-dim' },
          { value: variant.required_bytes, className: fill }
        ]}
      />
      <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 font-mono text-[10px] uppercase tracking-[0.06em] text-mute">
        <span className="flex items-center gap-1.5">
          <i className="inline-block h-[7px] w-[7px] rounded-[1px] bg-dim" />
          Loaded {formatBytes(used)}
        </span>
        <span
          className={`flex items-center gap-1.5 ${tone}`}
          title={`${formatBytes(variant.size_bytes)} file; GPU share of the weights plus KV-cache headroom`}
        >
          <i className={`inline-block h-[7px] w-[7px] rounded-[1px] ${FIT_FILL[fit]}`} />
          {variant.quant ?? variant.key} +{formatBytes(variant.required_bytes)}
        </span>
        <span className="flex items-center gap-1.5">
          <i className="inline-block h-[7px] w-[7px] rounded-[1px] bg-[#1c1e1b]" />
          Free {formatBytes(Math.max(0, budget - after))}
        </span>
      </div>
    </div>
  )
}

function VariantsTable({ detail }: { detail: CatalogDetail }) {
  const navigate = useNavigate()
  const mlx = useMlxStatus()
  const isMlx = detail.format === 'mlx'
  const vision = detail.engine === 'mlx_vlm'
  const engineReady = vision ? mlx.data?.vision.available : mlx.data?.available
  const needsEngine = isMlx && mlx.data != null && !engineReady
  const qc = useQueryClient()
  const hfToken = useHfToken()
  const { used, budget } = useGpuUsage()
  const [busy, setBusy] = useState<string | null>(null)
  const [started, setStarted] = useState<Record<string, boolean>>({})
  const [error, setError] = useState<string | null>(null)
  const [hovered, setHovered] = useState<string | null>(null)
  const { item } = detail
  const copies = useLocalCopies()
  const needsToken = item.source === 'hf' && item.gated && hfToken.data && !hfToken.data.set

  async function download(v: Variant) {
    setError(null)
    if (needsToken) {
      navigate('/settings?focus=hf-token')
      return
    }
    if (
      v.fit === 'toolarge' &&
      !window.confirm(
        `${v.quant ?? v.key} (${formatBytes(v.size_bytes)}) is likely too large for this Mac's memory and may not load or run very slowly. Download anyway?`
      )
    ) {
      return
    }
    setBusy(v.key)
    try {
      await api.post<Download>('/api/downloads', {
        source: item.source,
        id: item.id,
        variant_key: v.key,
        format: detail.format
      })
      setStarted((s) => ({ ...s, [v.key]: true }))
      void qc.invalidateQueries({ queryKey: ['downloads'] })
    } catch (err) {
      const code = errorCode(err)
      if (code === 'already_exists') setError('This variant is already in your library or downloading.')
      else if (code === 'mlx_not_installed' || code === 'mlx_broken') setError(`${errorMessage(err)}.`)
      else if (code === 'insufficient_disk') setError(`Not enough free disk space. ${errorMessage(err)}`)
      else setError(errorMessage(err))
    } finally {
      setBusy(null)
    }
  }

  if (detail.variants.length === 0) {
    return (
      <div className="text-[13px] text-mute">
        {isMlx ? 'No MLX weights (config.json + safetensors) found in this repository.' : 'No GGUF files found in this repository.'}
      </div>
    )
  }

  const focus =
    detail.variants.find((v) => v.key === hovered) ??
    detail.variants.find((v) => v.key === detail.recommended) ??
    detail.variants[0]

  return (
    <div className="space-y-3">
      {budget > 0 && <FitCheck variant={focus} used={used} budget={budget} />}
      <div className="flex items-center gap-2.5">
        <span className="hud-label">Quants</span>
        <span className="font-mono text-[11px] tracking-[0.04em] text-fg">Variants</span>
        <span className="font-mono text-[11px] tabular-nums text-mute">{detail.variants.length}</span>
        {needsToken && (
          <button
            className="ml-auto flex items-center gap-1 font-mono text-[11px] text-warn hover:underline"
            onClick={() => navigate('/settings?focus=hf-token')}
          >
            Gated model: set a Hugging Face token
            <Icon name="chev" className="h-3 w-3" />
          </button>
        )}
      </div>
      <ErrorText>{error}</ErrorText>
      <table className="w-full border-separate border-spacing-0 text-[13px]">
        <thead>
          <tr className="text-left font-mono text-[10px] uppercase tracking-[0.14em] text-mute">
            <th className="pb-1.5 pl-2 font-normal">Quant</th>
            <th className="pb-1.5 pr-2 font-normal">Size</th>
            <th className="pb-1.5 pr-2 font-normal">Speed</th>
            <th className="pb-1.5 pr-3 font-normal">Footprint</th>
            <th className="pb-1.5 pr-2 font-normal">Fit</th>
            <th className="pb-1.5" />
          </tr>
        </thead>
        <tbody>
          {detail.variants.map((v) => {
            const recommended = detail.recommended === v.key
            const frac = budget > 0 ? Math.min(1, v.required_bytes / budget) : 0
            const cell = `border-t border-dashed border-[#22251f] py-2.5 ${recommended ? 'bg-signal/[0.08]' : 'group-hover:bg-tile2/60'}`
            const k = variantKey(item.source, item.id, v.key)
            const installed = copies.models.get(k)
            const pending = copies.downloads.get(k)
            return (
              <tr
                key={v.key}
                onMouseEnter={() => setHovered(v.key)}
                onMouseLeave={() => setHovered((h) => (h === v.key ? null : h))}
                className="group"
              >
                <td className={`${cell} rounded-l-lg pl-2 pr-2`}>
                  <div className="flex items-center gap-2">
                    <span className={`font-mono text-[13px] ${recommended ? 'text-signal' : 'text-fg'}`}>{v.quant ?? '—'}</span>
                    {recommended && <Badge color="signal">Recommended</Badge>}
                    {installed && <Badge color="live">In library</Badge>}
                  </div>
                  <div className="mt-0.5 max-w-[220px] truncate font-mono text-[10px] text-mute" title={v.key}>
                    {v.key}
                    {v.files.length > 1 ? ` · ${v.files.length} parts` : ''}
                    {v.mmproj ? ' · +mmproj' : ''}
                  </div>
                </td>
                <td className={`${cell} whitespace-nowrap pr-2 font-mono tabular-nums text-[#b4b6af]`}>
                  {formatBytes(v.size_bytes)}
                </td>
                <td className={`${cell} whitespace-nowrap pr-2 font-mono tabular-nums text-[#b4b6af]`} title={TPS_TITLE}>
                  {formatTps(v.est_tps)}
                </td>
                <td className={`${cell} w-[22%] pr-3`}>
                  <div className="flex items-center gap-2">
                    <div className="relative h-1.5 min-w-[56px] flex-1 overflow-hidden rounded-full bg-[#1c1e1b]">
                      <i
                        className={`absolute inset-y-0 left-0 rounded-full ${FIT_FILL[v.fit]}`}
                        style={{ width: `${Math.max(frac > 0 ? 2 : 0, frac * 100)}%` }}
                      />
                    </div>
                    <span
                      className="w-8 text-right font-mono text-[10px] tabular-nums text-mute"
                      title={`Needs ${formatBytes(v.required_bytes)} of GPU memory at a modest context`}
                    >
                      {budget > 0 ? `${Math.round((v.required_bytes / budget) * 100)}%` : '—'}
                    </span>
                  </div>
                </td>
                <td className={`${cell} pr-2`}>
                  <FitBadge fit={v.fit} />
                </td>
                <td className={`${cell} rounded-r-lg pr-2 text-right`}>
                  {detail.unsupported ? (
                    <span className="font-mono text-[11px] text-fault" title={detail.unsupported}>
                      Unsupported
                    </span>
                  ) : needsEngine ? (
                    <button
                      className="inline-flex items-center gap-1 whitespace-nowrap font-mono text-[11px] text-warn hover:underline"
                      onClick={() => navigate('/settings?focus=mlx')}
                    >
                      {vision ? 'Install vision engine first' : 'Install MLX engine first'}
                      <Icon name="chev" className="h-3 w-3" />
                    </button>
                  ) : installed ? (
                    <button
                      className="inline-flex items-center gap-1 font-mono text-[11px] text-live hover:underline"
                      onClick={() => navigate('/library')}
                    >
                      In library
                      <Icon name="check" className="h-3 w-3" />
                    </button>
                  ) : pending || started[v.key] ? (
                    <button
                      className="inline-flex items-center gap-1 font-mono text-[11px] capitalize text-signal hover:underline"
                      onClick={() => navigate('/library')}
                    >
                      {pending ? pending.status : 'queued'}
                      <Icon name="check" className="h-3 w-3" />
                    </button>
                  ) : (
                    <Button
                      size="sm"
                      variant={recommended ? 'primary' : 'secondary'}
                      disabled={busy !== null}
                      onClick={() => void download(v)}
                    >
                      {busy === v.key ? (
                        <Spinner className="h-3 w-3" />
                      ) : (
                        <>
                          <Icon name="download" className="h-3.5 w-3.5" />
                          Download
                        </>
                      )}
                    </Button>
                  )}
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}
