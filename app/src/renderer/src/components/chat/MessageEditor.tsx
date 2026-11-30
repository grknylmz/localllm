import { useLayoutEffect, useRef, useState } from 'react'
import type { AttachmentRef } from '../../types'
import { AttachmentChip } from '../Attachments'
import { Button } from '../ui'

/**
 * Inline editor for a sent user message. Save & resend (⌘Enter) replaces the message, drops
 * everything after it, and streams a new reply; Esc cancels. Attachments can be removed.
 * `onSave` gets `attachmentIds` only when the attachments changed.
 */
export function MessageEditor({
  content,
  attachments,
  disabled = false,
  onSave,
  onCancel
}: {
  content: string
  attachments: AttachmentRef[]
  disabled?: boolean
  onSave: (content: string, attachmentIds?: string[]) => void
  onCancel: () => void
}) {
  const [text, setText] = useState(content)
  const [kept, setKept] = useState(attachments)
  const ref = useRef<HTMLTextAreaElement>(null)

  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, 320)}px`
  }, [text])

  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    el.focus()
    el.setSelectionRange(el.value.length, el.value.length)
  }, [])

  const changedAttachments = kept.length !== attachments.length
  const canSave = !disabled && (text.trim().length > 0 || kept.length > 0)

  function save() {
    if (!canSave) return
    onSave(text, changedAttachments ? kept.map((a) => a.id) : undefined)
  }

  return (
    <div className="rounded-[14px] border border-signal/60 bg-[#0b0c0b]">
      {kept.length > 0 && (
        <div className="flex flex-wrap gap-2 border-b border-[#2a2d27] p-2.5">
          {kept.map((a) => (
            <AttachmentChip key={a.id} att={a} onRemove={() => setKept((list) => list.filter((x) => x.id !== a.id))} />
          ))}
        </div>
      )}
      <textarea
        ref={ref}
        rows={1}
        aria-label="Edit message"
        className="block max-h-80 min-h-[33px] w-full resize-none bg-transparent px-4 py-2.5 text-[16px] font-medium leading-[1.5] text-white focus:outline-none"
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.preventDefault()
            e.stopPropagation()
            onCancel()
          } else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing) {
            e.preventDefault()
            save()
          }
        }}
      />
      <div className="flex items-center justify-end gap-2 px-2.5 pb-2.5">
        <span className="mr-auto pl-1.5 font-mono text-[10px] tracking-[0.08em] text-dim">
          ⌘↵ SAVE · ESC CANCEL · LATER MESSAGES ARE REPLACED
        </span>
        <Button variant="ghost" size="sm" onClick={onCancel}>
          Cancel
        </Button>
        <Button variant="primary" size="sm" className="font-semibold" disabled={!canSave} onClick={save}>
          Save &amp; resend
        </Button>
      </div>
    </div>
  )
}
