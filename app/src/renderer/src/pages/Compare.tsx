import { useEffect, useRef, useState } from 'react'
import { errorMessage, streamChat } from '../api'
import { Composer, ToggleChip } from '../components/Composer'
import { Icon } from '../components/Icon'
import { Markdown } from '../components/Markdown'
import { PageHeader } from '../components/Page'
import { StatsLine, ThinkingBlock } from '../components/MessageParts'
import { SourcesList, ToolGlyph, ToolTraceBlock, collectSources, withApproval, type ToolRun } from '../components/ToolTrace'
import { BigNum, Button, ErrorText, Led, ModelSelect, SegBar, StatePill, Tile, TileLabel, inputClass } from '../components/ui'
import { formatBytes, formatCtx } from '../lib/format'
import { useModels, useModelState } from '../lib/hooks'
import type { Model, Stats, WebSource } from '../types'

interface Turn {
  role: 'user' | 'assistant'
  content: string
  reasoning: string
  stats: Stats | null
  error: string | null
  loading: boolean
  tools: ToolRun[]
  /** Union of the tools' sources, kept with the turn so the Markdown memo holds. */
  sources: WebSource[]
  notices: string[]
}

const newTurn = (role: Turn['role'], content: string): Turn => ({
  role,
  content,
  reasoning: '',
  stats: null,
  error: null,
  loading: false,
  tools: [],
  sources: [],
  notices: []
})

interface Column {
  modelId: string | null
  turns: Turn[]
  streaming: boolean
  /** Stream delta events (content + reasoning) of the reply in flight. */
  deltas: number
  firstAt: number | null
  lastAt: number | null
}

const emptyColumn = (): Column => ({ modelId: null, turns: [], streaming: false, deltas: 0, firstAt: null, lastAt: null })

const CHANNELS = [
  { tag: 'CH 1', short: 'CH1', text: 'text-signal', border: 'border-signal/50', bar: 'bg-signal' },
  { tag: 'CH 2', short: 'CH2', text: 'text-live', border: 'border-live/40', bar: 'bg-live' }
] as const

/** Tokens/sec of the reply in flight: delta events over the time since the first one. */
function liveRate(col: Column): number | null {
  if (col.firstAt === null || col.lastAt === null) return null
  const secs = (col.lastAt - col.firstAt) / 1000
  return secs >= 0.25 ? (col.deltas - 1) / secs : null
}

/** Live rate while streaming, otherwise the last reply's measured rate. */
function channelRate(col: Column): number | null {
  if (col.streaming) return liveRate(col)
  return col.turns[col.turns.length - 1]?.stats?.tokens_per_sec ?? null
}

export default function ComparePage() {
  const models = useModels()
  const list = models.data ?? []
  const [columns, setColumns] = useState<[Column, Column]>([emptyColumn(), emptyColumn()])
  const [system, setSystem] = useState('')
  const [webSearch, setWebSearch] = useState(false)
  const abortRef = useRef<AbortController | null>(null)
  const streaming = columns.some((c) => c.streaming)

  useEffect(() => () => abortRef.current?.abort(), [])

  function updateColumn(idx: number, fn: (c: Column) => Column) {
    setColumns((cols) => {
      const next = [...cols] as [Column, Column]
      next[idx] = fn(next[idx])
      return next
    })
  }

  function updateLastTurn(idx: number, fn: (t: Turn) => Turn) {
    updateColumn(idx, (c) => {
      const turns = [...c.turns]
      turns[turns.length - 1] = fn(turns[turns.length - 1])
      return { ...c, turns }
    })
  }

  function countDelta(idx: number) {
    const now = performance.now()
    updateColumn(idx, (c) => ({ ...c, deltas: c.deltas + 1, firstAt: c.firstAt ?? now, lastAt: now }))
  }

  async function runColumn(idx: number, col: Column, text: string, signal: AbortSignal) {
    const history = col.turns
      .filter((t) => !t.error)
      .map((t) => ({ role: t.role, content: t.content }))
    const messages = [
      ...(system.trim() ? [{ role: 'system', content: system }] : []),
      ...history,
      { role: 'user', content: text }
    ]
    updateColumn(idx, (c) => ({
      ...c,
      streaming: true,
      deltas: 0,
      firstAt: null,
      lastAt: null,
      turns: [
        ...c.turns,
        newTurn('user', text),
        newTurn('assistant', '')
      ]
    }))
    try {
      const body = { model_id: col.modelId, messages, ...(webSearch ? { params: { web_search: true } } : {}) }
      await streamChat('/api/complete', body, signal, (ev) => {
        switch (ev.type) {
          case 'status':
            updateLastTurn(idx, (t) => ({ ...t, loading: ev.state === 'loading' }))
            break
          case 'delta':
            countDelta(idx)
            updateLastTurn(idx, (t) => ({ ...t, loading: false, content: t.content + ev.content }))
            break
          case 'reasoning':
            countDelta(idx)
            updateLastTurn(idx, (t) => ({ ...t, loading: false, reasoning: t.reasoning + ev.content }))
            break
          case 'tool_call':
            updateLastTurn(idx, (t) => ({
              ...t,
              loading: false,
              tools: [...t.tools, { id: ev.id, name: ev.name, arguments: ev.arguments, result: null }]
            }))
            break
          case 'tool_result':
            updateLastTurn(idx, (t) => {
              const i = t.tools.findLastIndex((r) => r.id === ev.tool.id && !r.result)
              const run = { id: ev.tool.id, name: ev.tool.name, arguments: ev.tool.arguments, result: ev.tool }
              const tools = i < 0 ? [...t.tools, run] : t.tools.map((r, j) => (j === i ? run : r))
              return { ...t, tools, sources: ev.tool.sources.length ? collectSources(tools) : t.sources }
            })
            break
          case 'tool_approval':
            updateLastTurn(idx, (t) => ({ ...t, loading: false, tools: withApproval(t.tools, ev) }))
            break
          case 'notice':
            updateLastTurn(idx, (t) => ({ ...t, notices: [...t.notices, ev.message] }))
            break
          case 'done':
            updateLastTurn(idx, (t) => ({ ...t, stats: ev.stats }))
            break
          case 'error':
            updateLastTurn(idx, (t) => ({ ...t, error: ev.message }))
            break
        }
      })
    } catch (err) {
      updateLastTurn(idx, (t) => ({ ...t, error: errorMessage(err) }))
    } finally {
      updateLastTurn(idx, (t) => ({ ...t, loading: false }))
      updateColumn(idx, (c) => ({ ...c, streaming: false }))
    }
  }

  function send(text: string) {
    const ctrl = new AbortController()
    abortRef.current = ctrl
    columns.forEach((col, idx) => {
      if (col.modelId) void runColumn(idx, col, text, ctrl.signal)
    })
  }

  function clear() {
    setColumns(([a, b]) => [
      { ...emptyColumn(), modelId: a.modelId },
      { ...emptyColumn(), modelId: b.modelId }
    ])
  }

  const anyModel = columns.some((c) => c.modelId)
  const canSend = anyModel && !streaming
  const rates = columns.map(channelRate)

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 px-3.5 pb-3.5 pt-2">
      <PageHeader title="Compare" subtitle="2 channels · shared prompt">
        <Button size="sm" variant="secondary" disabled={streaming} onClick={clear}>
          <Icon name="trash" className="h-3.5 w-3.5" />
          Clear
        </Button>
      </PageHeader>

      <Tile className="shrink-0 px-[18px] py-3.5">
        <div className="flex items-start gap-4">
          <TileLabel icon={<Icon name="cpu" className="h-3.5 w-3.5" />} className="w-[150px] shrink-0 pt-2">
            System prompt
          </TileLabel>
          <textarea
            className={inputClass('h-14 flex-1 resize-none')}
            placeholder="Shared system prompt (optional)"
            value={system}
            onChange={(e) => setSystem(e.target.value)}
          />
        </div>
      </Tile>

      <div className="grid min-h-0 flex-1 grid-cols-2 gap-3">
        {columns.map((col, idx) => (
          <ChannelTile
            key={idx}
            idx={idx}
            col={col}
            rate={rates[idx]}
            models={list}
            disabled={streaming}
            onModel={(id) => updateColumn(idx, (c) => ({ ...c, modelId: id }))}
          />
        ))}
      </div>

      <Tile className="shrink-0 px-[18px] py-4">
        <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.5fr)] items-center gap-6">
          <RaceMeter rates={rates} live={streaming} />
          <Composer
            disabled={!canSend}
            streaming={streaming}
            placeholder={anyModel ? 'Send to both models…' : 'Pick at least one model'}
            onSend={send}
            onStop={() => abortRef.current?.abort()}
            actions={
              <ToggleChip
                name="web_search"
                label="Web search"
                icon={<ToolGlyph name="globe" />}
                checked={webSearch}
                title="Both models may search the web and read pages; answers cite their sources"
                onChange={setWebSearch}
              />
            }
          />
        </div>
      </Tile>
    </div>
  )
}

function RaceMeter({ rates, live }: { rates: (number | null)[]; live: boolean }) {
  const max = Math.max(1, ...rates.map((r) => r ?? 0))
  const [a, b] = rates
  let lead: string | null = null
  if (a != null && b != null && a > 0 && b > 0 && a !== b) {
    const [win, lo, hi] = a > b ? [CHANNELS[0].short, b, a] : [CHANNELS[1].short, a, b]
    lead = `${win} +${Math.round((hi / lo - 1) * 100)}%`
  }
  return (
    <div className="min-w-0">
      <TileLabel
        icon={<Icon name="bolt" className="h-3.5 w-3.5" />}
        right={
          live ? (
            <span className="flex items-center gap-1.5 text-live">
              <Led color="live" pulse />
              LIVE
            </span>
          ) : (
            lead && <span className="text-fg">{lead}</span>
          )
        }
      >
        Race · TOK/S
      </TileLabel>
      <div className="mt-3 space-y-2">
        {CHANNELS.map((ch, i) => (
          <div key={ch.short} className="flex items-center gap-3">
            <span className="w-8 font-mono text-[10px] tracking-[0.1em] text-mute">{ch.short}</span>
            <div className="min-w-0 flex-1">
              <SegBar value={(rates[i] ?? 0) / max} segments={36} color={ch.bar} className="h-2.5" />
            </div>
            <span className={`w-14 text-right font-mono text-[11.5px] tabular-nums ${rates[i] != null ? 'text-fg' : 'text-dim'}`}>
              {rates[i] != null ? rates[i]!.toFixed(1) : '—'}
            </span>
          </div>
        ))}
      </div>
    </div>
  )
}

function ChannelTile({
  idx,
  col,
  rate,
  models,
  disabled,
  onModel
}: {
  idx: number
  col: Column
  rate: number | null
  models: Model[]
  disabled: boolean
  onModel: (id: string | null) => void
}) {
  const ch = CHANNELS[idx]
  const model = models.find((m) => m.id === col.modelId) ?? null
  const { state } = useModelState(model)
  const scrollRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const el = scrollRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [col.turns])

  const meta = model
    ? [model.quant, formatBytes(model.size_bytes), `CTX ${formatCtx(model.load_ctx)}`, model.has_vision ? 'VISION' : null]
        .filter(Boolean)
        .join(' · ')
    : 'NO MODEL'

  return (
    <Tile className="px-[18px] pb-3 pt-4">
      <div className="flex items-center gap-3">
        <span className={`shrink-0 rounded-md border px-1.5 py-px font-mono text-[10.5px] tracking-[0.12em] ${ch.border} ${ch.text}`}>
          {ch.tag}
        </span>
        <div className="min-w-0 flex-1">
          <div className={disabled ? 'pointer-events-none opacity-60' : ''}>
            <ModelSelect models={models} value={col.modelId} onChange={onModel} className="w-full max-w-[320px]" />
          </div>
          <div className="mt-1.5 flex items-center gap-3">
            <span className="truncate font-mono text-[10.5px] uppercase tracking-[0.06em] text-mute">{meta}</span>
            {model && <StatePill state={state} />}
          </div>
        </div>
        <div className="shrink-0 text-right">
          <div className="hud-label justify-end">{col.streaming ? 'Live' : 'Last'}</div>
          <BigNum
            value={rate != null ? rate.toFixed(1) : '—'}
            unit="TOK/S"
            className={`mt-1 text-[30px] ${rate != null ? (col.streaming ? ch.text : 'text-fg') : 'text-dim'}`}
          />
        </div>
      </div>

      <div
        ref={scrollRef}
        className="-mx-[18px] mt-3 min-h-0 flex-1 space-y-4 overflow-y-auto border-t border-dashed border-[#22251f] px-[18px] pt-4"
      >
        {col.turns.length === 0 && (
          <div className="flex flex-col items-center gap-2 pt-12 text-[13px] text-mute">
            <Icon name={model ? 'compare' : 'cpu'} className="h-5 w-5 text-dim" />
            {model ? 'Ready to compare.' : 'No model selected.'}
          </div>
        )}
        {col.turns.map((t, i) => {
          const last = i === col.turns.length - 1
          return t.role === 'user' ? (
            <div
              key={i}
              className="ml-auto w-fit max-w-[85%] whitespace-pre-wrap rounded-2xl border border-line2 bg-tile2 px-3.5 py-2 text-[14px] text-fg"
            >
              {t.content}
            </div>
          ) : (
            <div key={i} className="space-y-2">
              {t.loading && (
                <div className="flex items-center gap-2 font-mono text-[11px] tracking-[0.06em] text-warn">
                  <Led color="warn" pulse />
                  Loading model…
                </div>
              )}
              {t.reasoning && <ThinkingBlock text={t.reasoning} active={col.streaming && !t.content && last} />}
              <ToolTraceBlock runs={t.tools} notices={t.notices} live={col.streaming && last} compact />
              {t.content && <Markdown sources={t.sources.length ? t.sources : undefined}>{t.content}</Markdown>}
              {!t.content && !t.reasoning && !t.error && col.streaming && last && !t.loading && (
                <span className="inline-block h-[15px] w-2 animate-pulse bg-signal align-middle" />
              )}
              {t.error && <ErrorText>{t.error}</ErrorText>}
              <SourcesList sources={t.sources} />
              {t.stats && <StatsLine stats={t.stats} showTtft />}
            </div>
          )
        })}
      </div>
    </Tile>
  )
}
