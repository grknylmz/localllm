import { useEffect, useState } from 'react'
import { api } from '../api'
import type { AttachmentKind, AttachmentRef } from '../types'
import { Icon } from './Icon'

const KIND_LABEL: Record<AttachmentKind, string> = { image: 'IMG', pdf: 'PDF', text: 'TXT', document: 'DOC' }

/** Short type label: the extension for Office documents (DOCX, PPTX, XLSX), else the kind. */
function kindLabel(att: AttachmentRef): string {
  const ext = att.name.includes('.') ? att.name.split('.').pop()?.toUpperCase() : undefined
  return att.kind === 'document' && ext ? ext.slice(0, 4) : KIND_LABEL[att.kind]
}

export function AttachmentThumb({ id, className = 'h-10 w-10' }: { id: string; className?: string }) {
  const [url, setUrl] = useState<string | null>(null)
  useEffect(() => {
    let objectUrl: string | null = null
    let cancelled = false
    api
      .blob(`/api/attachments/${id}/content`)
      .then((b) => {
        if (cancelled) return
        objectUrl = URL.createObjectURL(b)
        setUrl(objectUrl)
      })
      .catch(() => {})
    return () => {
      cancelled = true
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [id])
  if (!url) return <div className={`${className} animate-pulse rounded-md bg-tile2`} />
  return <img src={url} alt="" className={`${className} rounded-md border border-line object-cover`} />
}

export function AttachmentChip({
  att,
  onRemove,
  note
}: {
  att: AttachmentRef
  onRemove?: () => void
  note?: string
}) {
  return (
    <div className="flex max-w-xs items-center gap-2 rounded-lg border border-line2 bg-tile2 py-1 pl-1 pr-2 font-mono text-[11px]">
      {att.kind === 'image' ? (
        <AttachmentThumb id={att.id} className="h-8 w-8" />
      ) : (
        <span className="flex h-8 w-8 shrink-0 flex-col items-center justify-center gap-px rounded-md bg-[#0b0c0b] text-mute">
          <Icon name="file" className="h-3.5 w-3.5" />
          <span className="text-[7.5px] tracking-[0.1em]">{kindLabel(att)}</span>
        </span>
      )}
      <div className="min-w-0">
        <div className="truncate text-fg" title={att.name}>
          {att.name}
        </div>
        {note && <div className="text-[10px] text-warn">{note}</div>}
      </div>
      {onRemove && (
        <button
          className="ml-1 rounded p-0.5 text-mute transition-colors hover:text-fg"
          onClick={onRemove}
          aria-label="Remove attachment"
        >
          <Icon name="x" className="h-3.5 w-3.5" />
        </button>
      )}
    </div>
  )
}
