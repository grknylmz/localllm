import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { api, errorCode, errorMessage } from '../../api'
import type { ToolApprovalEvent } from '../../types'
import { Button, Led } from '../ui'

/** `mcp__server__tool` → `server › tool`; other tool names as-is. */
export function toolLabel(name: string): string {
  const m = /^mcp__(.+?)__(.+)$/.exec(name)
  return m ? `${m[1]} › ${m[2]}` : name
}

/** Last path segment of a folder, for labels. */
function basename(p: string | null): string {
  return p?.split('/').filter(Boolean).pop() ?? 'workspace'
}

/**
 * Inline prompt for a tool call waiting on the user (`data-approval`): tool, server, the arguments
 * (collapsible), Approve / Deny and "Always allow". Focused on mount; Enter approves, Esc denies.
 */
export function ToolApproval({ approval, onDecided }: { approval: ToolApprovalEvent; onDecided: (approved: boolean) => void }) {
  const [showArgs, setShowArgs] = useState(true)
  const [always, setAlways] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const ref = useRef<HTMLDivElement>(null)
  const args = useMemo(() => JSON.stringify(approval.arguments, null, 2) ?? 'null', [approval.arguments])
  const wsName = basename(approval.workspace)
  const target =
    approval.kind === 'workspace'
      ? `in ${wsName}`
      : approval.kind === 'mcp'
        ? approval.server
        : approval.kind === 'browser'
          ? 'browser'
          : null
  const fields =
    approval.kind === 'workspace' && approval.arguments && typeof approval.arguments === 'object' && !Array.isArray(approval.arguments)
      ? Object.entries(approval.arguments as Record<string, unknown>)
      : null

  useEffect(() => {
    ref.current?.focus({ preventScroll: true })
  }, [])

  async function decide(approve: boolean) {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      await api.post(`/api/tool-approvals/${encodeURIComponent(approval.id)}`, { approve, always: approve && always })
      onDecided(approve)
    } catch (err) {
      // Already answered elsewhere, timed out, or the stream ended: nothing left to decide.
      if (errorCode(err) === 'not_found') onDecided(approve)
      else {
        setError(errorMessage(err))
        setBusy(false)
      }
    }
  }

  function onKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      void decide(false)
    } else if (e.key === 'Enter' && !(e.target instanceof HTMLButtonElement)) {
      e.preventDefault()
      e.stopPropagation()
      void decide(true)
    }
  }

  return (
    <div
      ref={ref}
      data-approval={approval.id}
      tabIndex={0}
      onKeyDown={onKeyDown}
      className="mx-2.5 mb-2.5 rounded-lg border border-warn/50 bg-warn/[0.04] px-3 py-2.5 outline-none focus-visible:border-warn focus:ring-1 focus:ring-warn/40"
    >
      <div className="flex items-center gap-2 font-mono text-[10px] uppercase tracking-[0.12em] text-warn">
        <Led color="warn" pulse />
        Approval required
        {approval.server && (
          <span className="ml-auto normal-case tracking-[0.04em] text-mute">
            MCP server <span className="text-fg">{approval.server}</span>
          </span>
        )}
        {approval.kind === 'browser' && <span className="ml-auto normal-case tracking-[0.04em] text-mute">your Chrome via rly</span>}
        {approval.kind === 'workspace' && (
          <span className="ml-auto normal-case tracking-[0.04em] text-mute" title={approval.workspace ?? ''}>
            workspace <span className="text-fg">{wsName}</span>
          </span>
        )}
      </div>
      <div className="mt-1.5 flex items-center gap-2">
        <span className="min-w-0 truncate font-mono text-[12.5px] text-fg" title={approval.name}>
          {toolLabel(approval.name)}
        </span>
        <button
          type="button"
          className="ml-auto shrink-0 font-mono text-[10.5px] tracking-[0.04em] text-mute hover:text-fg"
          onClick={() => setShowArgs((o) => !o)}
          aria-expanded={showArgs}
        >
          Arguments {showArgs ? '[−]' : '[+]'}
        </button>
      </div>
      {showArgs &&
        (fields ? (
          <div className="mt-1.5 space-y-1.5">
            {fields.map(([k, v]) => (
              <div key={k}>
                <div className="font-mono text-[10px] uppercase tracking-[0.1em] text-mute">{k}</div>
                <pre className={ARGS_PRE}>{typeof v === 'string' ? v : JSON.stringify(v)}</pre>
              </div>
            ))}
          </div>
        ) : (
          <pre className={`mt-1.5 ${ARGS_PRE}`}>{args}</pre>
        ))}
      <div className="mt-2.5 flex flex-wrap items-center gap-2">
        <Button size="sm" variant="primary" disabled={busy} onClick={() => void decide(true)} title="Run this tool call (Enter)">
          Approve <span className="opacity-60">⏎</span>
        </Button>
        <Button size="sm" variant="danger" disabled={busy} onClick={() => void decide(false)} title="Do not run this tool call (Esc)">
          Deny <span className="opacity-60">Esc</span>
        </Button>
        {target && (
          <label className="ml-1 flex cursor-pointer select-none items-center gap-1.5 font-mono text-[11px] tracking-[0.02em] text-mute hover:text-fg">
            <input
              type="checkbox"
              className="accent-live"
              checked={always}
              disabled={busy}
              onChange={(e) => setAlways(e.target.checked)}
            />
            Always allow {target}
            {(approval.kind === 'browser' || approval.kind === 'workspace') && <span className="text-dim">(until restart)</span>}
          </label>
        )}
      </div>
      {error && <div className="mt-2 font-mono text-[11px] text-fault">{error}</div>}
    </div>
  )
}

const ARGS_PRE =
  'max-h-56 overflow-auto whitespace-pre-wrap break-words rounded-md border border-line2 bg-[#0b0c0b] px-2.5 py-2 font-mono text-[11px] leading-relaxed text-mute'
