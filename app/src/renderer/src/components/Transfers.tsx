import { Link } from 'react-router-dom'
import { formatBytes, formatDate, formatDuration } from '../lib/format'
import { useEvents } from '../store/events'
import type { Download, DownloadStatus } from '../types'
import { Icon } from './Icon'
import { BigNum, Button, Led, SegBar, Tile } from './ui'

export type DownloadOp = 'pause' | 'resume' | 'cancel' | 'remove'

const STATUS_TEXT: Record<DownloadStatus, string> = {
  queued: 'text-mute',
  downloading: 'text-signal',
  paused: 'text-warn',
  verifying: 'text-live',
  completed: 'text-live',
  failed: 'text-fault',
  cancelled: 'text-mute'
}

const STATUS_LED: Record<DownloadStatus, 'live' | 'signal' | 'warn' | 'fault' | 'off'> = {
  queued: 'off',
  downloading: 'signal',
  paused: 'warn',
  verifying: 'live',
  completed: 'live',
  failed: 'fault',
  cancelled: 'off'
}

const BAR_COLOR: Partial<Record<DownloadStatus, string>> = {
  completed: 'bg-live',
  verifying: 'bg-live',
  paused: 'bg-warn',
  failed: 'bg-fault'
}

export const SOURCE_LABEL: Record<string, string> = { hf: 'Hugging Face', ollama: 'Ollama', modelscope: 'ModelScope' }

function StatusLabel({ status }: { status: DownloadStatus }) {
  return (
    <span className={`inline-flex items-center gap-1.5 font-mono text-[11px] tracking-[0.04em] ${STATUS_TEXT[status]}`}>
      <Led color={STATUS_LED[status]} pulse={status === 'downloading' || status === 'verifying'} />
      {status}
    </span>
  )
}

function DownloadError({ error }: { error: string }) {
  return (
    <div className="mt-2 font-mono text-[11px] leading-relaxed text-fault">
      {error}
      {error.startsWith('auth_required') && (
        <>
          {' '}
          <Link to="/settings?focus=hf-token" className="text-signal hover:underline">
            Open Settings
          </Link>
        </>
      )}
    </div>
  )
}

/** An in-flight (queued, downloading, paused, verifying) download. */
export function TransferTile({ d, onAction }: { d: Download; onAction: (op: DownloadOp) => void }) {
  const live = useEvents((s) => s.progress[d.id])
  const done = Math.max(live?.done_bytes ?? 0, d.done_bytes)
  const total = live?.total_bytes || d.total_bytes
  const frac = total > 0 ? Math.min(1, done / total) : 0
  const speed = d.status === 'downloading' ? (live?.bytes_per_sec ?? 0) : 0
  const eta = speed > 0 ? (total - done) / speed : NaN
  const moving = d.status === 'downloading' || d.status === 'verifying'

  return (
    <Tile className="px-[18px] py-4">
      <div className="flex items-center gap-2">
        <StatusLabel status={d.status} />
        <span className="ml-auto font-mono text-[10.5px] tracking-[0.04em] text-mute">
          {SOURCE_LABEL[d.source] ?? d.source}
        </span>
      </div>
      <div className="mt-2.5 truncate text-[15px] font-semibold tracking-tight text-fg">{d.repo}</div>
      <div className="truncate font-mono text-[11px] text-mute">{d.variant}</div>
      <BigNum
        value={Math.floor(frac * 100)}
        unit={`% · ${formatBytes(total)}`}
        className={`mt-3 text-[46px] ${moving ? 'text-fg' : 'text-mute'}`}
      />
      <div className={`mt-3 ${d.status === 'verifying' ? 'animate-pulse' : ''}`}>
        <SegBar value={frac} segments={32} color={BAR_COLOR[d.status] ?? 'bg-signal'} />
      </div>
      <div className="mt-2.5 flex flex-wrap gap-x-3 font-mono text-[10.5px] tabular-nums tracking-[0.04em] text-mute">
        <span>
          {formatBytes(done)} / {formatBytes(total)}
        </span>
        {d.status === 'downloading' && (
          <>
            <span className="text-fg">{formatBytes(speed)}/s</span>
            <span>ETA {formatDuration(eta)}</span>
          </>
        )}
      </div>
      {d.error && <DownloadError error={d.error} />}
      <div className="mt-3.5 flex items-center justify-end gap-1.5">
        {(d.status === 'downloading' || d.status === 'queued') && (
          <Button size="sm" onClick={() => onAction('pause')}>
            <Icon name="pause" className="h-3.5 w-3.5" />
            Pause
          </Button>
        )}
        {d.status === 'paused' && (
          <Button size="sm" variant="accent" onClick={() => onAction('resume')}>
            <Icon name="play" className="h-3.5 w-3.5" />
            Resume
          </Button>
        )}
        <Button
          size="sm"
          className="hover:!border-fault/50 hover:!bg-fault/10 hover:!text-fault"
          onClick={() => window.confirm('Cancel this download and delete partial files?') && onAction('cancel')}
        >
          <Icon name="x" className="h-3.5 w-3.5" />
          Cancel
        </Button>
      </div>
    </Tile>
  )
}

/** A finished (completed, failed, cancelled) download. */
export function HistoryRow({ d, onAction }: { d: Download; onAction: (op: DownloadOp) => void }) {
  return (
    <div className="border-t border-dashed border-[#22251f] py-2.5 first:border-t-0">
      <div className="flex items-center gap-3">
        <div className="w-[92px] shrink-0">
          <StatusLabel status={d.status} />
        </div>
        <div className="min-w-0 flex-1">
          <div className="truncate text-[13.5px] text-fg">{d.repo}</div>
          <div className="truncate font-mono text-[10.5px] tracking-[0.04em] text-mute">
            {d.variant} · {SOURCE_LABEL[d.source] ?? d.source}
          </div>
        </div>
        <span className="shrink-0 font-mono text-[10.5px] tabular-nums text-mute">
          {formatBytes(d.status === 'completed' ? d.total_bytes : d.done_bytes)}
        </span>
        <span className="w-[84px] shrink-0 text-right font-mono text-[10.5px] tabular-nums text-dim">
          {formatDate(d.created_at)}
        </span>
        <div className="flex shrink-0 items-center gap-1.5">
          {d.status === 'failed' && (
            <Button size="sm" variant="accent" onClick={() => onAction('resume')}>
              <Icon name="refresh" className="h-3.5 w-3.5" />
              Retry
            </Button>
          )}
          <Button size="sm" variant="ghost" onClick={() => onAction('remove')}>
            <Icon name="x" className="h-3.5 w-3.5" />
            Remove
          </Button>
        </div>
      </div>
      {d.error && <DownloadError error={d.error} />}
    </div>
  )
}
