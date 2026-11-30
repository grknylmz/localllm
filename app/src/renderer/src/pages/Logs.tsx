import { useQuery } from '@tanstack/react-query'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { api, errorCode, errorMessage } from '../api'
import { Icon } from '../components/Icon'
import { PageHeader } from '../components/Page'
import { Button, ErrorText, Led, Spinner, Tile, TileLabel, inputClass } from '../components/ui'
import { formatBytes, formatDate } from '../lib/format'
import { useCopy, useVisible } from '../lib/hooks'
import type { LogSource, LogTail } from '../types'

const TAIL_CHOICES = [500, 2000, 5000]

type Level = 'error' | 'warn' | 'marker' | null

/** Daemon (tracing) `<ts>  WARN …` and llama.cpp `<t> W …` level prefixes. */
const LEVEL_PREFIX = /^\S+Z\s+(ERROR|WARN|INFO|DEBUG|TRACE)\b|^(?:[\d.]+ )?([EWIDT]) /

/** Line severity for highlighting: explicit level prefixes, else keywords; daemon `====` markers. */
function lineLevel(line: string): Level {
  if (line.startsWith('==== ')) return /exited|failed|did not become ready|crash/i.test(line) ? 'error' : 'marker'
  const m = LEVEL_PREFIX.exec(line)
  if (m) {
    const level = m[1] ?? m[2]
    return level.startsWith('E') ? 'error' : level.startsWith('W') ? 'warn' : null
  }
  if (/\b(error|fatal|panic|failed)\b/i.test(line)) return 'error'
  if (/\bwarn(ing)?\b/i.test(line)) return 'warn'
  return null
}

const LEVEL_CLASS: Record<Exclude<Level, null>, string> = {
  error: 'text-fault bg-fault/5',
  warn: 'text-warn',
  marker: 'text-signal'
}

const utf8 = new TextEncoder()

/** Lines written after the view was cleared at `clearedSize` bytes (the tail ends at `size`). */
function linesSince(tail: LogTail, clearedSize: number): string[] {
  if (tail.size < clearedSize) return tail.lines // rotated or truncated since
  let bytes = tail.size - clearedSize
  let n = 0
  while (bytes > 0 && n < tail.lines.length) {
    bytes -= utf8.encode(tail.lines[tail.lines.length - 1 - n]).length + 1
    n++
  }
  return n === 0 ? [] : tail.lines.slice(-n)
}

export default function LogsPage() {
  const [params, setParams] = useSearchParams()
  const source = params.get('source') ?? 'daemon'
  const [tailN, setTailN] = useState(TAIL_CHOICES[0])
  const [follow, setFollow] = useState(true)
  const [filter, setFilter] = useState('')
  const [cleared, setCleared] = useState<{ source: string; size: number } | null>(null)
  const [revealError, setRevealError] = useState<string | null>(null)
  const [copied, copy] = useCopy()
  const visible = useVisible()
  const scrollRef = useRef<HTMLDivElement>(null)
  const stickRef = useRef(true)

  const sources = useQuery({
    queryKey: ['logs'],
    queryFn: () => api.get<LogSource[]>('/api/logs'),
    refetchInterval: follow && visible ? 10_000 : false
  })
  const tail = useQuery({
    queryKey: ['logs', source, tailN],
    queryFn: () => api.get<LogTail>(`/api/logs/${encodeURIComponent(source)}?tail=${tailN}`),
    refetchInterval: follow && visible ? 2000 : false,
    retry: (count, err) => errorCode(err) !== 'not_found' && count < 2
  })

  const current = sources.data?.find((s) => s.id === source)
  const lines = useMemo(() => {
    if (!tail.data) return []
    const all = cleared?.source === source ? linesSince(tail.data, cleared.size) : tail.data.lines
    const q = filter.trim().toLowerCase()
    return q ? all.filter((l) => l.toLowerCase().includes(q)) : all
  }, [tail.data, cleared, source, filter])

  useEffect(() => {
    stickRef.current = true
    setRevealError(null)
  }, [source])

  useLayoutEffect(() => {
    const el = scrollRef.current
    if (el && follow && stickRef.current) el.scrollTop = el.scrollHeight
  }, [lines, follow])

  async function reveal() {
    setRevealError(null)
    try {
      const { path } = await api.get<{ path: string }>(`/api/logs/${encodeURIComponent(source)}/path`)
      await window.localllm.revealPath(path)
    } catch (e) {
      setRevealError(errorMessage(e))
    }
  }

  const missing = tail.isError && errorCode(tail.error) === 'not_found'

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 px-3.5 pb-3.5 pt-2">
      <PageHeader title="Logs" subtitle="daemon · model servers" />
      <div className="flex min-h-0 flex-1 gap-3">
        <Tile className="w-[270px] shrink-0 overflow-hidden">
          <div className="border-b border-line px-4 py-3">
            <TileLabel icon={<Icon name="terminal" className="h-3.5 w-3.5" />}>Sources</TileLabel>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
            {sources.isPending && <Spinner className="m-3" />}
            {sources.isError && <ErrorText>{errorMessage(sources.error)}</ErrorText>}
            {sources.data?.map((s) => (
              <button
                key={s.id}
                onClick={() => setParams({ source: s.id }, { replace: true })}
                className={`flex w-full flex-col gap-0.5 rounded-lg px-3 py-2 text-left transition-colors ${
                  s.id === source ? 'bg-tile2 text-fg' : 'text-[#b7b9b2] hover:bg-tile2/60'
                }`}
              >
                <span className="flex w-full items-center gap-2 text-[13px]">
                  {s.running !== undefined && <Led color={s.running ? 'live' : 'off'} />}
                  <span className="min-w-0 truncate">{s.name}</span>
                </span>
                <span className="font-mono text-[10px] tracking-[0.04em] text-mute">
                  {formatBytes(s.size)}
                  {s.modified && ` · ${formatDate(s.modified)}`}
                </span>
              </button>
            ))}
          </div>
        </Tile>

        <Tile className="min-w-0 flex-1 overflow-hidden">
          <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-line px-4 py-2.5">
            <TileLabel className="mr-2 min-w-0 max-w-[260px]">{current?.name ?? source}</TileLabel>
            <input
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder="Filter lines"
              className={inputClass('h-8 w-[200px] font-mono text-[12px]')}
            />
            <select
              value={tailN}
              onChange={(e) => setTailN(Number(e.target.value))}
              title="Lines to load from the end of the file"
              className="h-8 rounded-lg border border-line2 bg-[#0b0c0b] px-2 font-mono text-[11.5px] text-fg focus:border-signal focus:outline-none"
            >
              {TAIL_CHOICES.map((n) => (
                <option key={n} value={n}>
                  Last {n}
                </option>
              ))}
            </select>
            <div className="ml-auto flex items-center gap-1.5">
              <Button
                size="sm"
                variant={follow ? 'accent' : 'secondary'}
                onClick={() => setFollow((f) => !f)}
                title="Refresh every 2 seconds and keep the newest lines in view"
              >
                <Icon name={follow ? 'pause' : 'play'} className="h-3.5 w-3.5" />
                Follow
              </Button>
              <Button size="sm" disabled={lines.length === 0} onClick={() => copy(lines.join('\n'))}>
                <Icon name={copied ? 'check' : 'copy'} className="h-3.5 w-3.5" />
                {copied ? 'Copied' : 'Copy'}
              </Button>
              <Button size="sm" disabled={missing} onClick={() => void reveal()}>
                <Icon name="folder" className="h-3.5 w-3.5" />
                Reveal in Finder
              </Button>
              <Button
                size="sm"
                variant="ghost"
                disabled={!tail.data}
                onClick={() => tail.data && setCleared({ source, size: tail.data.size })}
                title="Hide the lines shown so far; new lines keep appearing"
              >
                Clear view
              </Button>
            </div>
          </div>
          {revealError && (
            <div className="px-4 pt-2">
              <ErrorText>{revealError}</ErrorText>
            </div>
          )}
          <div
            ref={scrollRef}
            onScroll={(e) => {
              const el = e.currentTarget
              stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40
            }}
            className="min-h-0 flex-1 overflow-auto bg-[#080908] py-2 font-mono text-[11.5px] leading-[1.55]"
          >
            {tail.isPending && <Spinner className="m-4" />}
            {missing && <div className="px-4 py-3 text-mute">No log yet — it is written the next time this model loads.</div>}
            {tail.isError && !missing && (
              <div className="px-4">
                <ErrorText>{errorMessage(tail.error)}</ErrorText>
              </div>
            )}
            {tail.data?.truncated && !filter && cleared?.source !== source && (
              <div className="px-4 pb-1 text-dim">… older lines not shown</div>
            )}
            {tail.data && lines.length === 0 && (
              <div className="px-4 py-3 text-mute">{filter ? 'No matching lines.' : 'Nothing logged yet.'}</div>
            )}
            {lines.map((line, i) => {
              const level = lineLevel(line)
              return (
                <div
                  key={i}
                  className={`whitespace-pre-wrap break-all px-4 ${level ? LEVEL_CLASS[level] : 'text-[#b7b9b2]'}`}
                >
                  {line || ' '}
                </div>
              )
            })}
          </div>
          <footer className="flex h-9 shrink-0 items-center gap-2 border-t border-line px-4 font-mono text-[10.5px] tracking-[0.04em] text-mute">
            <Led color={follow && visible ? 'live' : 'off'} pulse={follow && visible && tail.isFetching} />
            {follow ? 'Following' : 'Paused'} · {lines.length} line{lines.length === 1 ? '' : 's'}
            {tail.data && ` · ${formatBytes(tail.data.size)}`}
          </footer>
        </Tile>
      </div>
    </div>
  )
}
