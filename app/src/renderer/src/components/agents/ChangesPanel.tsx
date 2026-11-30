import { useState } from 'react'
import { errorMessage } from '../../api'
import { useSessionChanges, useSessionDiff } from '../../lib/agents'
import type { ChangedFile } from '../../types'
import { DiffLines } from '../ToolTrace'
import { ErrorText, Spinner } from '../ui'

/** Live git changes of a session's folder since its base commit; files expand to their diff. */
export function ChangesPanel({ sessionId }: { sessionId: string }) {
  const changes = useSessionChanges(sessionId, true)
  const [open, setOpen] = useState<string | null>(null)
  const c = changes.data
  return (
    <div className="flex w-[320px] shrink-0 flex-col overflow-hidden rounded-lg border border-line bg-tile">
      <div className="flex h-7 shrink-0 items-center gap-2 border-b border-line px-2.5 font-mono text-[11px] text-mute">
        {c?.git ? (
          <>
            <span className="text-live">+{c.added}</span>
            <span className="text-fault">−{c.removed}</span>
            <span>
              · {c.files.length}
              {c.truncated ? '+' : ''} files
            </span>
            {c.base && <span className="ml-auto">base {c.base}</span>}
          </>
        ) : (
          <span>Changes</span>
        )}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {changes.isPending && (
          <div className="p-3">
            <Spinner />
          </div>
        )}
        {changes.isError && (
          <div className="p-2">
            <ErrorText>{errorMessage(changes.error)}</ErrorText>
          </div>
        )}
        {c && !c.git && <div className="p-3 text-[12.5px] text-mute">Not a git repository</div>}
        {c?.git && c.files.length === 0 && <div className="p-3 text-[12.5px] text-mute">No changes</div>}
        {c?.files.map((f) => (
          <FileRow key={f.path} sessionId={sessionId} file={f} open={open === f.path} onToggle={() => setOpen(open === f.path ? null : f.path)} />
        ))}
      </div>
    </div>
  )
}

function FileRow({ sessionId, file: f, open, onToggle }: { sessionId: string; file: ChangedFile; open: boolean; onToggle: () => void }) {
  return (
    <div className="border-b border-dashed border-[#22251f]">
      <button className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left font-mono text-[11px] hover:bg-tile2" onClick={onToggle}>
        <span className={`w-3 shrink-0 ${f.status === 'D' ? 'text-fault' : f.status === 'M' ? 'text-signal' : 'text-live'}`}>{f.status}</span>
        <span className="min-w-0 flex-1 truncate" title={f.path}>
          {f.path}
        </span>
        {f.added === null ? (
          <span className="shrink-0 text-mute">bin</span>
        ) : (
          <span className="shrink-0">
            <span className="text-live">+{f.added}</span>
            {f.removed ? <span className="text-fault"> −{f.removed}</span> : null}
          </span>
        )}
      </button>
      {open && <FileDiffView sessionId={sessionId} path={f.path} />}
    </div>
  )
}

function FileDiffView({ sessionId, path }: { sessionId: string; path: string }) {
  const diff = useSessionDiff(sessionId, path)
  if (diff.isPending) return <Spinner className="m-2" />
  if (diff.isError) return <ErrorText>{errorMessage(diff.error)}</ErrorText>
  return (
    <div className="overflow-x-auto bg-base px-2.5 py-1.5 font-mono text-[10.5px] leading-[1.5]">
      <div className="w-max min-w-full whitespace-pre">
        <DiffLines diff={diff.data.diff} />
      </div>
      {diff.data.truncated && <div className="mt-1 text-warn">Diff truncated</div>}
    </div>
  )
}
