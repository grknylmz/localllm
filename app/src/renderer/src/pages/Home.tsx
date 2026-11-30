import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { api, errorMessage } from '../api'
import { Icon } from '../components/Icon'
import { MemoryMap, Sparkline } from '../components/telemetry'
import { BigNum, Button, ErrorText, Kbd, Led, SegBar, Tile, TileLabel } from '../components/ui'
import { basename, harnessName, useAgentFolders, useAgentSessions, useLaunchAgent } from '../lib/agents'
import { useChats, useStartChat } from '../lib/chats'
import { formatBytes, formatCount, formatCtx } from '../lib/format'
import {
  ACTIVE_DOWNLOAD,
  footprint,
  useDownloads,
  useGpuUsage,
  useLoadedModels,
  useModels,
  useNow,
  useStatsSummary,
  useSystem
} from '../lib/hooks'
import { loadModel } from '../lib/preflight'
import { LOW_DISK_BYTES, pressureLabel, useLatestSample } from '../lib/system'
import { useEvents } from '../store/events'
import type { CatalogDetail, CatalogItem, Download, LoggedEvent, Message, Model, SearchPage } from '../types'

const GB = 1024 ** 3

export default function HomePage({ onOpenPalette }: { onOpenPalette: () => void }) {
  const now = useNow(60_000)
  const connected = useEvents((s) => s.connected)
  const faults = useEvents((s) => Object.values(s.runtime).filter((r) => r.state === 'error').length)
  const status = !connected ? 'DAEMON OFFLINE' : faults ? `${faults} MODEL FAULT${faults > 1 ? 'S' : ''}` : 'ALL SYSTEMS NOMINAL'
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 px-3.5 pb-3.5 pt-2">
      <header className="flex shrink-0 items-end gap-4 px-1 pt-1.5">
        <h1 className="text-[30px] font-bold leading-none tracking-[-0.04em]">Mission control</h1>
        <span className="hud-label pb-0.5">
          {now.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' })} ·{' '}
          <span className={!connected || faults ? 'text-warn' : ''}>{status}</span>
        </span>
        <button
          onClick={onOpenPalette}
          className="no-drag ml-auto flex h-[38px] w-[380px] items-center gap-2.5 rounded-xl border border-line bg-tile px-3.5 text-[13px] text-mute hover:border-line2 hover:text-fg"
        >
          <Icon name="search" />
          Find models, chats, actions
          <Kbd className="ml-auto">⌘K</Kbd>
        </button>
      </header>
      <div className="grid min-h-0 flex-1 grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)_minmax(0,1fr)_minmax(0,0.95fr)] grid-rows-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,0.9fr)] gap-3">
        <MemoryTile />
        <ThroughputTile />
        <EventLogTile />
        <ResumeTile />
        <HotModelsTile />
        <TransferTile />
        <TrendingTile />
        <AgentsTile />
      </div>
    </div>
  )
}

function MemoryTile() {
  const { used, budget, loaded } = useGpuUsage()
  return (
    <Tile className="col-span-2 px-[18px] py-4">
      <TileLabel right={budget ? `${formatBytes(budget)} limit` : undefined}>Unified memory · GPU budget</TileLabel>
      <div className="mt-3 flex items-end gap-5">
        <BigNum value={(used / GB).toFixed(1)} unit={`/ ${(budget / GB).toFixed(1)} GB`} />
        <div className="pb-1 font-mono text-[10.5px] uppercase leading-[1.7] tracking-[0.06em] text-mute">
          {loaded.length} loaded · {budget ? Math.round((used / budget) * 100) : 0}% of budget
          <br />
          {formatBytes(Math.max(0, budget - used))} headroom
        </div>
      </div>
      <div className="mt-auto pt-3">
        <MemoryMap models={loaded} budget={budget} />
      </div>
    </Tile>
  )
}

function ThroughputTile() {
  const stats = useStatsSummary()
  const samples = stats.data?.samples ?? []
  const latest = samples[0]
  const series = samples.slice(0, 24).map((s) => s.tokens_per_sec).reverse()
  const peak = series.length ? Math.max(...series) : 0
  const avg = series.length ? series.reduce((a, b) => a + b, 0) / series.length : 0
  return (
    <Tile live className="px-[18px] py-4">
      <TileLabel icon={<Icon name="bolt" className="h-3.5 w-3.5" />} right={latest ? 'LAST REPLY' : undefined} className="!text-[#090a09]/55">
        Throughput
      </TileLabel>
      <BigNum
        className="mt-3 text-[56px]"
        value={latest ? latest.tokens_per_sec.toFixed(1) : '—'}
        unit="TOK/S"
        unitClassName="text-[#090a09]/55"
      />
      <div className="mt-auto">
        {series.length > 1 ? (
          <Sparkline values={series} stroke="#090a09" height={64} />
        ) : (
          <div className="pb-6 font-mono text-[11px] text-[#090a09]/60">Chat with a model to see throughput.</div>
        )}
      </div>
      <div className="mt-1.5 font-mono text-[10px] tracking-[0.06em] text-[#090a09]/60">
        PEAK {peak.toFixed(1)} · AVG {avg.toFixed(1)}
        {latest ? ` · TTFT ${(latest.ttft_ms / 1000).toFixed(2)}S` : ''} · TODAY {formatCount(stats.data?.today_tokens ?? 0)} TOK
      </div>
    </Tile>
  )
}

const RUNTIME_COLOR: Record<string, string> = {
  ready: 'text-live',
  loading: 'text-warn',
  error: 'text-fault',
  unloaded: 'text-mute'
}
const DL_COLOR: Record<string, string> = {
  completed: 'text-live',
  downloading: 'text-signal',
  failed: 'text-fault',
  cancelled: 'text-mute',
  paused: 'text-warn'
}

const ALERT_COLOR: Record<string, string> = {
  ok: 'text-live',
  warn: 'text-warn',
  serious: 'text-warn',
  critical: 'text-fault'
}

function LogLine({ e, models, downloads }: { e: LoggedEvent; models: Map<string, Model>; downloads: Map<string, Download> }) {
  const time = new Date(e.ts).toLocaleTimeString([], { hour12: false })
  const name = (id: string) => models.get(id)?.display_name ?? id.slice(0, 8)
  let body
  switch (e.type) {
    case 'runtime.status':
      body = (
        <>
          runtime <span className={RUNTIME_COLOR[e.state] ?? ''}>{e.state}</span> {name(e.model_id)}
        </>
      )
      break
    case 'download.status': {
      const d = downloads.get(e.id)
      body = (
        <>
          dl <span className={DL_COLOR[e.status] ?? ''}>{e.status}</span> {d ? `${d.repo.split('/').pop()} ${d.variant}` : e.id.slice(0, 8)}
        </>
      )
      break
    }
    case 'model.added':
      body = <>model.added {name(e.id)}</>
      break
    case 'model.removed':
      body = <>model.removed {name(e.id)}</>
      break
    case 'chat.completed':
      body = (
        <>
          reply {e.tokens} tok · <span className="text-live">{e.tokens_per_sec.toFixed(1)}/s</span> {name(e.model_id)}
        </>
      )
      break
    case 'mlx.install':
      body = (
        <>
          mlx engine install <span className={e.ok ? 'text-live' : 'text-fault'}>{e.ok ? 'ok' : 'failed'}</span>
        </>
      )
      break
    case 'chat.updated':
      body = <>chat titled “{e.title}”</>
      break
    case 'system.alert':
      body = (
        <>
          <span className={ALERT_COLOR[e.level]}>{e.kind.replace('_', ' ')}</span> {e.message}
        </>
      )
      break
    case 'agent.session':
      body = (
        <>
          agent <span className={e.status === 'running' ? 'text-live' : ''}>{e.status}</span> {e.id.slice(0, 8)}
        </>
      )
      break
  }
  return (
    <div className="truncate" title={e.ts}>
      <span className="text-dim">{time}</span> {body}
    </div>
  )
}

function EventLogTile() {
  const log = useEvents((s) => s.log)
  const connected = useEvents((s) => s.connected)
  const models = useModels()
  const downloads = useDownloads()
  const system = useSystem()
  const latest = useLatestSample()
  const pressure = pressureLabel(latest?.pressure)
  const modelMap = new Map((models.data ?? []).map((m) => [m.id, m]))
  const dlMap = new Map((downloads.data ?? []).map((d) => [d.id, d]))
  return (
    <Tile className="row-span-3 px-[18px] py-4">
      <TileLabel right={<span className={connected ? 'text-live' : 'text-warn'}>● {connected ? 'REC' : 'OFFLINE'}</span>}>Event log</TileLabel>
      <div className="mt-2 min-h-0 flex-1 overflow-y-auto font-mono text-[10.5px] leading-[2] text-mute">
        {log.length === 0 && <div className="text-dim">No events yet.</div>}
        {[...log].reverse().map((e, i) => (
          <LogLine key={`${e.ts}-${i}`} e={e} models={modelMap} downloads={dlMap} />
        ))}
      </div>
      <TileLabel className="mt-3" right={<Link to="/system">SYSTEM →</Link>}>
        System
      </TileLabel>
      <div className="mt-1.5 font-mono text-[11px]">
        {[
          { k: 'CPU', tab: 'cpu', v: latest ? `${latest.cpu_pct.toFixed(0)}%` : '—' },
          { k: 'GPU', tab: 'gpu', v: latest?.gpu_pct != null ? `${latest.gpu_pct.toFixed(0)}%` : '—' },
          {
            k: 'MEMORY',
            tab: 'memory',
            v: latest ? `${formatBytes(latest.mem_used_bytes)} / ${formatBytes(latest.mem_total_bytes)}` : '—',
            className: pressure.className
          },
          {
            k: 'DISK FREE',
            tab: 'disk',
            v: formatBytes(latest?.disk_free_bytes ?? system.data?.free_disk_bytes),
            className: latest && latest.disk_free_bytes < LOW_DISK_BYTES ? 'text-warn' : undefined
          }
        ].map((r) => (
          <Link
            key={r.k}
            to={`/system?tab=${r.tab}`}
            className="flex justify-between border-t border-dashed border-[#22251f] py-[7px] hover:text-live"
          >
            <span className="tracking-[0.08em] text-mute">{r.k}</span>
            <span className={r.className}>{r.v}</span>
          </Link>
        ))}
      </div>
    </Tile>
  )
}

function ResumeTile() {
  const chats = useChats()
  const models = useModels()
  const startChat = useStartChat()
  const navigate = useNavigate()
  const [text, setText] = useState('')
  const latest = chats.data?.[0]
  const messages = useQuery({
    queryKey: ['messages', latest?.id],
    queryFn: () => api.get<Message[]>(`/api/chats/${latest!.id}/messages`),
    enabled: !!latest
  })
  const model = models.data?.find((m) => m.id === latest?.model_id)
  const lastReply = messages.data?.filter((m) => m.role === 'assistant' && m.content).at(-1)
  const used = lastReply?.stats?.prompt_tokens != null ? lastReply.stats.prompt_tokens + lastReply.stats.tokens : null
  const snippet = lastReply?.content.replace(/[#*`>_]/g, '').replace(/\s+/g, ' ').trim().slice(-180)

  function submit() {
    if (!text.trim() || startChat.isPending) return
    startChat.mutate({ initialMessage: text })
  }

  return (
    <Tile className="row-span-2 px-[18px] py-4">
      <TileLabel icon={<Icon name="chat" className="h-3.5 w-3.5" />} right={latest ? '01' : undefined}>
        Resume session
      </TileLabel>
      {latest ? (
        <>
          <button
            onClick={() => navigate(`/chat/${latest.id}`)}
            className="mt-3 text-left text-[24px] font-bold leading-[1.12] tracking-[-0.03em] hover:text-live"
          >
            {latest.title}
          </button>
          <div className="mt-2 font-mono text-[10.5px] uppercase tracking-[0.06em] text-mute">
            {model?.display_name ?? 'No model'} · {messages.data?.length ?? 0} msg
            {used != null && model ? ` · ${formatCount(used)}/${formatCtx(model.load_ctx)} ctx` : ''}
          </div>
          {snippet && (
            <div className="mt-4 line-clamp-4 border-l-2 border-signal pl-3 text-[13.5px] leading-[1.6] text-[#b4b6af]">…{snippet}</div>
          )}
          <TileLabel className="mt-5">Recent</TileLabel>
          <div className="mt-1 min-h-0 overflow-hidden">
            {chats.data?.slice(1, 5).map((c) => (
              <Link
                key={c.id}
                to={`/chat/${c.id}`}
                className="flex items-center gap-2.5 border-t border-dashed border-[#22251f] py-2.5 text-[13.5px] first:border-t-0 hover:text-live"
              >
                <span className="min-w-0 flex-1 truncate">{c.title}</span>
                <span className="font-mono text-[10.5px] uppercase text-mute">
                  {new Date(c.updated_at).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}
                </span>
              </Link>
            ))}
          </div>
        </>
      ) : (
        <div className="mt-4 text-[13.5px] text-mute">No chats yet. Start one below.</div>
      )}
      <div className="mt-auto pt-3">
        {startChat.isError && <ErrorText>{errorMessage(startChat.error)}</ErrorText>}
        <div className="mt-2 flex items-center gap-3 rounded-[14px] border border-[#2a2d27] bg-[#0b0c0b] py-2 pl-4 pr-2">
          <span className="font-mono text-signal">❯</span>
          <input
            className="min-w-0 flex-1 bg-transparent text-[14px] text-fg placeholder:text-mute focus:outline-none"
            placeholder="New session — ask anything"
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && !e.nativeEvent.isComposing && submit()}
          />
          <Button variant="primary" size="sm" disabled={!text.trim() || startChat.isPending} onClick={submit}>
            Send
          </Button>
        </div>
      </div>
    </Tile>
  )
}

function HotModelsTile() {
  const loaded = useLoadedModels()
  const models = useModels()
  const runtime = useEvents((s) => s.runtime)
  const usage = useLatestSample()?.models ?? []
  const cold = (models.data ?? [])
    .filter((m) => !loaded.some((l) => l.id === m.id))
    .sort((a, b) => b.added_at.localeCompare(a.added_at))
    .slice(0, Math.max(1, 3 - loaded.length))
  return (
    <Tile className="px-[18px] py-4">
      <TileLabel right={<Link to="/library">LIBRARY →</Link>}>Hot models · {loaded.length}</TileLabel>
      <div className="mt-1.5 min-h-0 overflow-hidden">
        {[...loaded, ...cold].map((m) => {
          const state = runtime[m.id]?.state ?? (m.loaded ? (m.state ?? 'ready') : 'unloaded')
          const hot = state === 'ready' || state === 'loading'
          const fp = footprint(m)
          const proc = hot ? usage.find((u) => u.model_id === m.id) : undefined
          return (
            <div key={m.id} className="flex items-center gap-2.5 border-t border-dashed border-[#22251f] py-2.5 first:border-t-0">
              <Led color={state === 'ready' ? 'live' : state === 'loading' ? 'warn' : state === 'error' ? 'fault' : 'off'} pulse={state === 'loading'} />
              <div className="min-w-0 flex-1">
                <div className={`truncate text-[13.5px] ${hot ? '' : 'text-[#aeb0a9]'}`}>{m.display_name}</div>
                <div className="font-mono text-[10.5px] tracking-[0.04em] text-mute">
                  {m.quant ?? '—'} · {formatBytes(fp.total)}
                  {m.has_vision ? ' · VISION' : ''}
                  {hot ? '' : ' · COLD'}
                  {proc && ` · CPU ${proc.cpu_pct.toFixed(0)}% · RSS ${formatBytes(proc.rss_bytes)}`}
                </div>
              </div>
              {hot ? (
                <Button size="sm" onClick={() => void api.post(`/api/models/${m.id}/unload`)}>
                  Eject
                </Button>
              ) : (
                <Button size="sm" variant="accent" onClick={() => void loadModel(m)}>
                  Load
                </Button>
              )}
            </div>
          )
        })}
        {models.data?.length === 0 && (
          <div className="py-3 text-[13px] text-mute">
            Library is empty. <Link to="/discover" className="text-live underline">Discover models</Link>
          </div>
        )}
      </div>
    </Tile>
  )
}

function TransferTile() {
  const downloads = useDownloads()
  const progress = useEvents((s) => s.progress)
  const active = (downloads.data ?? []).filter((d) => ACTIVE_DOWNLOAD.includes(d.status))
  const d = active.find((x) => x.status === 'downloading') ?? active[0]
  const p = d ? progress[d.id] : undefined
  const done = p?.done_bytes ?? d?.done_bytes ?? 0
  const total = p?.total_bytes || d?.total_bytes || 0
  const frac = total ? done / total : 0
  const speed = d?.status === 'downloading' ? (p?.bytes_per_sec ?? 0) : 0
  const queued = active.filter((x) => x !== d).length
  return (
    <Tile className="px-[18px] py-4">
      <TileLabel icon={<Icon name="download" className="h-3.5 w-3.5" />} right={queued ? `${queued} queued` : undefined}>
        Transfer
      </TileLabel>
      {d ? (
        <>
          <Link to="/library" className="mt-2.5 truncate text-[15px] font-semibold hover:text-live">
            {d.repo.split('/').pop()}
          </Link>
          <div className="font-mono text-[10.5px] text-mute">
            {d.variant} · {d.status}
          </div>
          <BigNum
            className="mt-auto text-[56px]"
            value={Math.floor(frac * 100)}
            unit={`% · ${speed ? `${formatBytes(speed)}/S` : `${formatBytes(done)} / ${formatBytes(total)}`}`}
          />
          <div className="mt-2.5">
            <SegBar value={frac} color={d.status === 'paused' ? 'bg-warn' : 'bg-signal'} />
          </div>
        </>
      ) : (
        <div className="mt-auto pb-2 text-[13px] text-mute">
          No active transfers.{' '}
          <Link to="/discover" className="text-live underline">
            Discover models
          </Link>
        </div>
      )}
    </Tile>
  )
}

interface TrendingRow {
  item: CatalogItem
  size: number | null
  fit: CatalogDetail['variants'][number]['fit'] | null
}

const FIT_TEXT = { fits: ['FITS', 'text-live'], tight: ['TIGHT', 'text-warn'], toolarge: ['TOO LARGE', 'text-fault'] } as const

function TrendingTile() {
  const navigate = useNavigate()
  const trending = useQuery({
    queryKey: ['trending'],
    staleTime: 30 * 60_000,
    queryFn: async (): Promise<TrendingRow[]> => {
      const items = (await api.get<SearchPage>('/api/catalog/search?source=hf&q=&page=0')).items
      const rows = await Promise.all(
        items.slice(0, 8).map(async (item): Promise<TrendingRow> => {
          try {
            const d = await api.get<CatalogDetail>(`/api/catalog/detail?source=hf&id=${encodeURIComponent(item.id)}`)
            const v = d.variants.find((x) => x.key === d.recommended) ?? d.variants[0]
            return { item, size: v?.size_bytes ?? null, fit: v?.fit ?? null }
          } catch {
            return { item, size: null, fit: null }
          }
        })
      )
      // Prefer models whose recommended variant runs here.
      return [...rows.filter((r) => r.fit !== 'toolarge'), ...rows.filter((r) => r.fit === 'toolarge')].slice(0, 6)
    }
  })
  return (
    <Tile className="px-[18px] py-4">
      <TileLabel icon={<Icon name="sparkle" className="h-3.5 w-3.5" />} right={<Link to="/discover">DISCOVER →</Link>}>
        Trending · fits this machine
      </TileLabel>
      {trending.isPending ? (
        <div className="mt-4 font-mono text-[11px] text-mute">Scanning Hugging Face…</div>
      ) : trending.isError ? (
        <div className="mt-3">
          <ErrorText>{errorMessage(trending.error)}</ErrorText>
        </div>
      ) : (
        <div className="mt-1.5 min-h-0 overflow-hidden">
          {trending.data.map((r, i) => (
            <button
              key={r.item.id}
              onClick={() => navigate(`/discover?q=${encodeURIComponent(r.item.name)}&source=hf`)}
              className="flex w-full items-center gap-2.5 border-t border-dashed border-[#22251f] py-2.5 text-left text-[13.5px] first:border-t-0 hover:text-live"
            >
              <span className="font-mono text-[10.5px] text-mute">{String(i + 1).padStart(2, '0')}</span>
              <span className="min-w-0 flex-1 truncate">{r.item.name}</span>
              <span className="font-mono text-[10.5px] tracking-[0.04em] text-mute">
                {r.size != null ? formatBytes(r.size) : `${formatCount(r.item.downloads)} ↓`}{' '}
                {r.fit && <span className={FIT_TEXT[r.fit][1]}>{FIT_TEXT[r.fit][0]}</span>}
              </span>
            </button>
          ))}
        </div>
      )}
    </Tile>
  )
}

function AgentsTile() {
  const navigate = useNavigate()
  const sessions = useAgentSessions()
  const folders = useAgentFolders()
  const models = useModels()
  const launch = useLaunchAgent()
  const running = (sessions.data ?? []).filter((s) => s.status === 'running').length
  const recent = (folders.data ?? []).filter((f) => f.exists && models.data?.some((m) => m.id === f.model_id)).slice(0, 3)
  return (
    <Tile className="px-[18px] py-4">
      <TileLabel icon={<Icon name="terminal" className="h-3.5 w-3.5" />} right={<Link to="/agents">AGENTS →</Link>}>
        Agents
      </TileLabel>
      <Link to="/agents" className="mt-2.5 text-[15px] font-semibold hover:text-live">
        {running} running session{running === 1 ? '' : 's'}
      </Link>
      <div className="mt-1.5 min-h-0 overflow-hidden">
        {recent.map((f) => (
          <div key={f.path} className="flex items-center gap-2.5 border-t border-dashed border-[#22251f] py-2 first:border-t-0">
            <div className="min-w-0 flex-1">
              <div className="truncate text-[13.5px]" title={f.path}>
                {basename(f.path)}
              </div>
              <div className="font-mono text-[10.5px] tracking-[0.04em] text-mute">{harnessName(f.harness)}</div>
            </div>
            <Button
              size="sm"
              variant="accent"
              disabled={launch.isPending}
              onClick={() =>
                launch.mutate(
                  { harness: f.harness, model_id: f.model_id!, cwd: f.path },
                  { onSuccess: (s) => navigate(`/agents?session=${s.id}`) }
                )
              }
            >
              Launch
            </Button>
          </div>
        ))}
        {recent.length === 0 && <div className="py-2 text-[13px] text-mute">Run omp, pi or opencode on your local models.</div>}
      </div>
      {launch.isError && <ErrorText>{errorMessage(launch.error)}</ErrorText>}
    </Tile>
  )
}
