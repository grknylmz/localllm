import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { api } from '../api'
import type { RlyStatus, ToolApprovalEvent, ToolTrace, WebSource } from '../types'
import { ToolApproval, toolLabel } from './chat/ToolApproval'
import { docRoute } from '../lib/knowledge'
import { Icon } from './Icon'
import { Led } from './ui'

/** One tool call of a reply: the call as announced (`tool_call`) plus its result once it lands. */
export interface ToolRun {
  id: string
  name: string
  arguments: unknown
  result: ToolTrace | null
  /** Approval prompt the call waits on (streaming replies only). */
  approval?: ToolApprovalEvent | null
}

/** Attaches a `tool_approval` event to the unanswered run it gates. */
export function withApproval(runs: ToolRun[], ev: ToolApprovalEvent): ToolRun[] {
  const i = runs.findLastIndex((r) => r.id === ev.call_id && !r.result)
  if (i < 0) return [...runs, { id: ev.call_id, name: ev.name, arguments: ev.arguments, result: null, approval: ev }]
  return runs.map((r, j) => (j === i ? { ...r, approval: ev } : r))
}

/** Summaries the daemon gives calls the user declined or left unanswered. */
const DECLINED_SUMMARIES: Record<string, true> = { 'Declined by user': true, 'Approval timed out': true }

/** Saved replies carry finished traces only. */
export const runsFromTraces = (tools: ToolTrace[]): ToolRun[] =>
  tools.map((t) => ({ id: t.id, name: t.name, arguments: t.arguments, result: t }))

/** Union of the runs' sources, one per `n`, ordered by `n`. */
export function collectSources(runs: ToolRun[]): WebSource[] {
  const byN = new Map<number, WebSource>()
  for (const r of runs) for (const s of r.result?.sources ?? []) if (!byN.has(s.n)) byN.set(s.n, s)
  return [...byN.values()].sort((a, b) => a.n - b.n)
}

/** `GET /api/integrations/rly`, shared by the composer toggle and Settings. */
export function useRlyStatus() {
  return useQuery({
    queryKey: ['rly'],
    queryFn: () => api.get<RlyStatus>('/api/integrations/rly'),
    staleTime: 30_000
  })
}

export function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '')
  } catch {
    return url
  }
}

const SVG = {
  globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18"/><path d="M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/>',
  browser: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18"/><path d="M6.5 6.5h.01M9 6.5h.01"/>',
  page: '<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/>',
  plug: '<path d="M9 3v5M15 3v5"/><path d="M6 8h12v3a6 6 0 0 1-12 0z"/><path d="M12 17v4"/>'
} as const

/** Tool glyphs Icon lacks (globe, browser window, link, plug), same 24×24 stroke style. */
export function ToolGlyph({ name, className = 'h-3.5 w-3.5' }: { name: keyof typeof SVG; className?: string }) {
  return (
    <svg
      className={`shrink-0 ${className}`}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      dangerouslySetInnerHTML={{ __html: SVG[name] }}
    />
  )
}

function ToolIcon({ name }: { name: string }) {
  if (name === 'web_search') return <ToolGlyph name="globe" />
  if (name === 'web_fetch') return <ToolGlyph name="page" />
  if (name === 'browser') return <ToolGlyph name="browser" />
  if (name.startsWith('mcp__')) return <ToolGlyph name="plug" />
  if (name === 'knowledge_search') return <Icon name="book" className="h-3.5 w-3.5" />
  if (name === 'list_files') return <Icon name="folder" className="h-3.5 w-3.5" />
  if (name === 'read_file') return <Icon name="file" className="h-3.5 w-3.5" />
  if (name === 'search_files') return <Icon name="search" className="h-3.5 w-3.5" />
  if (name === 'write_file' || name === 'edit_file') return <Icon name="edit" className="h-3.5 w-3.5" />
  if (name.startsWith('note_')) return <Icon name="pin" className="h-3.5 w-3.5" />
  return <Icon name="terminal" className="h-3.5 w-3.5" />
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v : null)

/** What a running call is doing, from its arguments: the query, the URL, or the browser steps. */
function describeArgs(name: string, args: unknown): string {
  if (!args || typeof args !== 'object') return ''
  const a = args as Record<string, unknown>
  if (name === 'web_search' && str(a.query)) return `“${a.query as string}”`
  if (name === 'web_fetch' && str(a.url)) return a.url as string
  if (name === 'run_command' && str(a.command)) return `$ ${a.command as string}`
  if (name === 'list_files') return str(a.path) ?? '.'
  if (name === 'note_add') return str(a.text) ?? ''
  if (name === 'note_update' || name === 'note_delete') {
    const ref = `#${String(a.id ?? '?').replace(/^#/, '')}`
    if (name === 'note_delete') return ref
    return ref + (str(a.text) ? ` ${a.text as string}` : str(a.kind) ? ` → ${a.kind as string}` : '')
  }
  if (Array.isArray(a.steps)) {
    const steps = a.steps as Record<string, unknown>[]
    const parts = steps.slice(0, 4).map((s) => {
      const op = str(s?.do) ?? '?'
      const target = str(s?.url) ? hostOf(s.url as string) : str(s?.text) ? `“${(s.text as string).slice(0, 30)}”` : null
      return target ? `${op} ${target}` : op
    })
    return `${steps.length} step${steps.length === 1 ? '' : 's'} · ${parts.join(', ')}${steps.length > 4 ? ` +${steps.length - 4}` : ''}`
  }
  const first = Object.values(a).find((v) => typeof v === 'string')
  return typeof first === 'string' ? first : JSON.stringify(args)
}

/**
 * Tool calls of a reply, one row per call (`data-tool`, `data-state` awaiting | running | ok | failed |
 * declined | stopped), with an expandable preview and the call's sources; then the harness notices
 * (`data-notice`). `live` marks unanswered calls as running (otherwise they were cut off by Stop).
 */
export function ToolTraceBlock({
  runs,
  notices = [],
  live = false,
  compact = false
}: {
  runs: ToolRun[]
  notices?: string[]
  live?: boolean
  compact?: boolean
}) {
  if (runs.length === 0 && notices.length === 0) return null
  return (
    <div className={`${compact ? 'mb-2' : 'mb-3'} space-y-2`}>
      {runs.length > 0 && (
        <div data-tools className="overflow-hidden rounded-xl border border-white/[0.07] bg-white/[0.02]">
          {runs.map((r, i) => (
            <ToolRow key={`${i}:${r.id}`} run={r} live={live} compact={compact} />
          ))}
        </div>
      )}
      {notices.map((n, i) => (
        <div key={i} data-notice className="flex items-start gap-2 font-mono text-[11px] leading-snug text-warn">
          <Icon name="alert" className="mt-px h-3.5 w-3.5" />
          <span>{n}</span>
        </div>
      ))}
    </div>
  )
}

function ToolRow({ run, live, compact }: { run: ToolRun; live: boolean; compact: boolean }) {
  const [open, setOpen] = useState(false)
  const [decided, setDecided] = useState(false)
  const res = run.result
  const awaiting = !res && live && !!run.approval && !decided
  const state = res
    ? !res.ok && DECLINED_SUMMARIES[res.summary]
      ? 'declined'
      : res.ok
        ? 'ok'
        : 'failed'
    : awaiting
      ? 'awaiting'
      : live
        ? 'running'
        : 'stopped'
  const text = res?.summary || (awaiting ? 'Waiting for your approval' : describeArgs(run.name, run.arguments))
  const sources = res?.sources ?? []
  const expandable = !!res && (!!res.preview || sources.length > 0)
  return (
    <div data-tool={run.name} data-state={state} className="border-t border-white/[0.05] first:border-t-0">
      <button
        type="button"
        className={`flex w-full items-center gap-2.5 px-3 text-left font-mono tracking-[0.02em] transition-colors enabled:hover:bg-white/[0.03] ${
          compact ? 'py-1 text-[10.5px]' : 'py-1.5 text-[11px]'
        }`}
        onClick={() => setOpen((o) => !o)}
        disabled={!expandable}
        aria-expanded={open}
      >
        <span className={state === 'running' ? 'text-signal' : state === 'awaiting' ? 'text-warn' : 'text-mute'}>
          <ToolIcon name={run.name} />
        </span>
        <span className={`shrink-0 ${state === 'declined' ? 'text-mute line-through decoration-dim' : 'text-fg'}`} title={run.name}>
          {toolLabel(run.name)}
        </span>
        <span
          className={`min-w-0 flex-1 truncate ${state === 'failed' ? 'text-fault' : state === 'awaiting' ? 'text-warn' : 'text-mute'}`}
          title={text}
        >
          {text}
        </span>
        {sources.length > 0 && <span className="shrink-0 tabular-nums text-mute">{sources.length} SRC</span>}
        {state === 'declined' && <span className="shrink-0 text-[9.5px] tracking-[0.1em] text-mute">DECLINED</span>}
        <Led
          color={state === 'running' || state === 'awaiting' ? 'warn' : state === 'ok' ? 'live' : state === 'failed' ? 'fault' : 'off'}
          pulse={state === 'running' || state === 'awaiting'}
        />
        <span className={`w-6 shrink-0 text-right ${expandable ? 'text-mute' : 'text-dim'}`}>{open ? '[−]' : '[+]'}</span>
      </button>
      {awaiting && run.approval && <ToolApproval approval={run.approval} onDecided={() => setDecided(true)} />}
      {open && res && (
        <div className="space-y-2 px-2.5 pb-2.5">
          {res.preview && (
            <div className="max-h-60 overflow-y-auto whitespace-pre-wrap break-words rounded-md border border-line2 bg-[#0b0c0b] px-2.5 py-2 font-mono text-[11px] leading-relaxed text-mute">
              {run.name === 'edit_file' || run.name === 'write_file' ? <DiffLines diff={res.preview} /> : res.preview}
            </div>
          )}
          {sources.length > 0 && <SourceLinks sources={sources} />}
        </div>
      )}
    </div>
  )
}

/** Unified diff preview of a file edit: additions green, removals red, hunk headers in signal. */
export function DiffLines({ diff }: { diff: string }) {
  return (
    <>
      {diff.split('\n').map((line, i) => {
        const color =
          line.startsWith('+') && !line.startsWith('+++')
            ? 'text-live'
            : line.startsWith('-') && !line.startsWith('---')
              ? 'text-fault'
              : line.startsWith('@@')
                ? 'text-signal'
                : undefined
        return (
          <div key={i} className={color}>
            {line || ' '}
          </div>
        )
      })}
    </>
  )
}

function SourceLinks({ sources }: { sources: WebSource[] }) {
  return (
    <ol className="space-y-1">
      {sources.map((s) => {
        // Knowledge excerpts (`doc://…`) open the document on the Knowledge page.
        const route = docRoute(s.url)
        return (
          <li key={s.n}>
            <a
              href={route ? `#${route}` : s.url}
              target={route ? undefined : '_blank'}
              rel="noreferrer"
              data-source={s.n}
              className="group flex min-w-0 items-baseline gap-2.5 text-[12.5px]"
              title={route ? s.title : s.url}
            >
              <span className="w-7 shrink-0 font-mono text-[10.5px] tabular-nums text-signal">[{s.n}]</span>
              <span className="min-w-0 truncate text-fg group-hover:underline">{s.title || hostOf(s.url)}</span>
              <span className="shrink-0 font-mono text-[10.5px] text-mute">{route ? 'document' : hostOf(s.url)}</span>
            </a>
          </li>
        )
      })}
    </ol>
  )
}

/** `Sources` list under an answer (`data-sources`); `[n]` citations in the answer link to the same URLs. */
export function SourcesList({ sources }: { sources: WebSource[] }) {
  if (sources.length === 0) return null
  return (
    <div data-sources className="mt-4 border-t border-dashed border-line2 pt-3">
      <div className="hud-label mb-2 flex items-center gap-2">
        <ToolGlyph name="globe" className="h-3 w-3" />
        Sources · {sources.length}
      </div>
      <SourceLinks sources={sources} />
    </div>
  )
}
