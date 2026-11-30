import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { api, errorMessage } from '../../api'
import type { Note, NoteKind } from '../../types'
import { Icon } from '../Icon'
import { Badge, ErrorText, Tile, TileLabel, inputClass } from '../ui'

/** Mirrors `MAX_NOTES` / `MAX_CHARS` in daemon/src/notes.rs. */
const MAX_NOTES = 25
const MAX_CHARS = 1000

const KIND_COLOR: Record<NoteKind, string> = { fact: 'neutral', decision: 'signal', todo: 'amber', done: 'green' }

/**
 * The chat's session notes (the model's memory, kept with the note tools): the user can read, add,
 * edit, check off and delete them. Chat.tsx invalidates `['notes', chatId]` on note tool results,
 * so model edits show up while a reply streams.
 */
export function NotesTile({ chatId, enabled }: { chatId: string; enabled: boolean }) {
  const qc = useQueryClient()
  const key = ['notes', chatId]
  const notes = useQuery({ queryKey: key, queryFn: () => api.get<Note[]>(`/api/chats/${chatId}/notes`) })
  const invalidate = () => void qc.invalidateQueries({ queryKey: key })
  const add = useMutation({
    mutationFn: (body: { kind: NoteKind; text: string }) => api.post<Note>(`/api/chats/${chatId}/notes`, body),
    onSuccess: invalidate
  })
  const update = useMutation({
    mutationFn: ({ n, ...body }: { n: number; kind?: NoteKind; text?: string }) => api.patch<Note>(`/api/chats/${chatId}/notes/${n}`, body),
    onSuccess: invalidate
  })
  const remove = useMutation({
    mutationFn: (n: number) => api.del(`/api/chats/${chatId}/notes/${n}`),
    onSuccess: invalidate
  })
  const [kind, setKind] = useState<NoteKind>('fact')
  const [text, setText] = useState('')

  const list = notes.data ?? []
  const error = notes.error ?? add.error ?? update.error ?? remove.error

  function submit() {
    const t = text.trim()
    if (!t || add.isPending) return
    add.mutate({ kind, text: t }, { onSuccess: () => setText('') })
  }

  return (
    <Tile data-notes-tile className="shrink-0 px-[18px] py-3.5">
      <TileLabel right={enabled ? `${list.length}/${MAX_NOTES}` : 'OFF'}>Session notes</TileLabel>
      {!enabled && (
        <div className="mt-1.5 font-mono text-[11px] leading-snug text-mute">Off for this chat: the model doesn't see these. Turn on in Tools.</div>
      )}
      {notes.isSuccess && list.length === 0 ? (
        <div className="mt-2 text-[12px] leading-snug text-mute">
          No notes yet. The model saves facts, decisions and todos here as you chat; you can add your own.
        </div>
      ) : (
        <div className="mt-2 flex max-h-[260px] flex-col gap-1 overflow-y-auto">
          {list.map((note) => (
            <NoteRow
              key={note.n}
              note={note}
              onUpdate={(body) => update.mutate({ n: note.n, ...body })}
              onDelete={() => remove.mutate(note.n)}
            />
          ))}
        </div>
      )}
      {error && (
        <div className="mt-2">
          <ErrorText>{errorMessage(error)}</ErrorText>
        </div>
      )}
      <div className="mt-2 flex gap-1.5">
        <select
          name="note-kind"
          value={kind}
          onChange={(e) => setKind(e.target.value as NoteKind)}
          className={inputClass('shrink-0 px-1.5 font-mono text-[11px]')}
        >
          <option value="fact">fact</option>
          <option value="decision">decision</option>
          <option value="todo">todo</option>
        </select>
        <input
          name="note-text"
          maxLength={MAX_CHARS}
          placeholder="Add a note…"
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              submit()
            }
          }}
          className={inputClass('min-w-0 flex-1 text-[12px]')}
        />
      </div>
    </Tile>
  )
}

function NoteRow({
  note,
  onUpdate,
  onDelete
}: {
  note: Note
  onUpdate: (body: { kind?: NoteKind; text?: string }) => void
  onDelete: () => void
}) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(note.text)
  const done = note.kind === 'done'

  function save() {
    const t = draft.trim()
    setEditing(false)
    if (t && t !== note.text) onUpdate({ text: t })
  }

  return (
    <div data-note={note.n} data-kind={note.kind} className="group flex items-start gap-1.5 rounded-md px-1 py-1 hover:bg-tile2">
      {(note.kind === 'todo' || done) && (
        <input
          type="checkbox"
          className="mt-[3px] shrink-0 accent-signal"
          checked={done}
          title={done ? 'Mark as todo' : 'Mark as done'}
          onChange={(e) => onUpdate({ kind: e.target.checked ? 'done' : 'todo' })}
        />
      )}
      <Badge color={KIND_COLOR[note.kind]}>{note.kind}</Badge>
      <span className="mt-px shrink-0 font-mono text-[10.5px] text-mute">#{note.n}</span>
      {editing ? (
        <textarea
          name="note-edit"
          autoFocus
          maxLength={MAX_CHARS}
          rows={2}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={save}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault()
              save()
            } else if (e.key === 'Escape') {
              e.preventDefault()
              setDraft(note.text)
              setEditing(false)
            }
          }}
          className={inputClass('min-w-0 flex-1 resize-none px-2 py-1 text-[12px]')}
        />
      ) : (
        <span
          className={`min-w-0 flex-1 cursor-text break-words text-[12px] leading-snug ${done ? 'text-mute line-through' : 'text-fg'}`}
          title="Click to edit"
          onClick={() => {
            setDraft(note.text)
            setEditing(true)
          }}
        >
          {note.text}
        </span>
      )}
      <span className="mt-px shrink-0 font-mono text-[9.5px] tracking-[0.06em] text-mute">{note.author === 'model' ? 'AI' : 'YOU'}</span>
      <button type="button" title="Delete note" onClick={onDelete} className="shrink-0 text-mute hover:text-fault">
        <Icon name="trash" className="h-3.5 w-3.5" />
      </button>
    </div>
  )
}
