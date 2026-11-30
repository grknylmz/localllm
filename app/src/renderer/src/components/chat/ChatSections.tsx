import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState, type DragEvent, type MouseEvent, type ReactNode } from 'react'
import { api, errorMessage } from '../../api'
import type { Chat, Folder } from '../../types'
import { Icon } from '../Icon'
import { inputClass } from '../ui'

const COLLAPSED_KEY = 'chat.folders.collapsed'
const DRAG_TYPE = 'application/x-localllm-chat'

export function useFolders() {
  return useQuery({ queryKey: ['folders'], queryFn: () => api.get<Folder[]>('/api/folders') })
}

/** Opens the chat's context menu at the pointer (right-click) or under the clicked button. */
export type OpenChatMenu = (e: MouseEvent) => void

function loadCollapsed(): Set<string> {
  try {
    const ids: unknown = JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? '[]')
    return new Set(Array.isArray(ids) ? ids.filter((x): x is string => typeof x === 'string') : [])
  } catch {
    return new Set()
  }
}

function useOrganize() {
  const qc = useQueryClient()
  const patch = useMutation({
    mutationFn: ({ id, body }: { id: string; body: { pinned?: boolean; folder_id?: string | null } }) =>
      api.patch<Chat>(`/api/chats/${id}`, body),
    onSuccess: (chat) => {
      qc.setQueryData<Chat[]>(['chats'], (list) => list?.map((c) => (c.id === chat.id ? chat : c)))
      void qc.invalidateQueries({ queryKey: ['folders'] })
    }
  })
  const createFolder = useMutation({
    mutationFn: (name: string) => api.post<Folder>('/api/folders', { name }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['folders'] })
  })
  const renameFolder = useMutation({
    mutationFn: ({ id, name }: { id: string; name: string }) => api.patch<Folder>(`/api/folders/${id}`, { name }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['folders'] })
  })
  const deleteFolder = useMutation({
    mutationFn: (id: string) => api.del(`/api/folders/${id}`),
    onSuccess: (_d, id) => {
      qc.setQueryData<Chat[]>(['chats'], (list) => list?.map((c) => (c.folder_id === id ? { ...c, folder_id: null } : c)))
      void qc.invalidateQueries({ queryKey: ['folders'] })
    }
  })
  return { patch, createFolder, renameFolder, deleteFolder }
}

/**
 * The chat list split into Pinned, one collapsible section per folder, and the remaining chats.
 * Rows are drawn by the caller; this adds drag-and-drop onto section headers and the organize menu.
 */
export function ChatSections({
  chats,
  renderRow,
  newFolder,
  setNewFolder
}: {
  chats: Chat[]
  renderRow: (chat: Chat, index: number, openMenu: OpenChatMenu) => ReactNode
  /** The inline "new folder" input is open (toggled by the sidebar header button). */
  newFolder: boolean
  setNewFolder: (open: boolean) => void
}) {
  const folders = useFolders()
  const { patch, createFolder, renameFolder, deleteFolder } = useOrganize()
  const [collapsed, setCollapsed] = useState(loadCollapsed)
  const [menu, setMenu] = useState<{ chat: Chat; x: number; y: number } | null>(null)
  const [dropTarget, setDropTarget] = useState<string | null>(null)
  const [renamingFolder, setRenamingFolder] = useState<string | null>(null)
  /** Chat to move into the folder being created from its menu. */
  const [moveOnCreate, setMoveOnCreate] = useState<string | null>(null)

  function toggle(id: string) {
    setCollapsed((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...next]))
      return next
    })
  }

  function openMenu(chat: Chat): OpenChatMenu {
    return (e) => {
      e.preventDefault()
      e.stopPropagation()
      const r = e.currentTarget.getBoundingClientRect()
      const fromButton = e.type === 'click'
      setMenu({ chat, x: fromButton ? r.left : e.clientX, y: fromButton ? r.bottom + 2 : e.clientY })
    }
  }

  async function submitNewFolder(name: string) {
    const folder = await createFolder.mutateAsync(name)
    if (moveOnCreate) patch.mutate({ id: moveOnCreate, body: { folder_id: folder.id } })
    setMoveOnCreate(null)
    setNewFolder(false)
  }

  /** Drop handlers for a section header; `target` is a folder id, 'pinned', or 'none' (no folder). */
  function dropZone(target: string) {
    const apply = (chatId: string) => {
      const chat = chats.find((c) => c.id === chatId)
      if (!chat) return
      if (target === 'pinned') {
        if (!chat.pinned) patch.mutate({ id: chatId, body: { pinned: true } })
      } else {
        const folder_id = target === 'none' ? null : target
        if (chat.folder_id !== folder_id || chat.pinned) patch.mutate({ id: chatId, body: { folder_id, pinned: false } })
      }
    }
    return {
      onDragOver: (e: DragEvent) => {
        if (!e.dataTransfer.types.includes(DRAG_TYPE)) return
        e.preventDefault()
        e.dataTransfer.dropEffect = 'move'
        setDropTarget(target)
      },
      onDragLeave: () => setDropTarget((t) => (t === target ? null : t)),
      onDrop: (e: DragEvent) => {
        e.preventDefault()
        setDropTarget(null)
        const id = e.dataTransfer.getData(DRAG_TYPE)
        if (id) apply(id)
      }
    }
  }

  const folderList = folders.data ?? []
  const known = new Set(folderList.map((f) => f.id))
  const pinned = chats.filter((c) => c.pinned)
  const byFolder = new Map<string, Chat[]>()
  const rest: Chat[] = []
  for (const c of chats) {
    if (c.pinned) continue
    if (c.folder_id && known.has(c.folder_id)) {
      const list = byFolder.get(c.folder_id) ?? []
      list.push(c)
      byFolder.set(c.folder_id, list)
    } else rest.push(c)
  }

  let n = 0
  const rows = (list: Chat[]) =>
    list.map((c) => {
      const index = n++
      return (
        <div
          key={c.id}
          draggable
          onDragStart={(e) => {
            e.dataTransfer.setData(DRAG_TYPE, c.id)
            e.dataTransfer.effectAllowed = 'move'
          }}
          onDragEnd={() => setDropTarget(null)}
          onContextMenu={openMenu(c)}
        >
          {renderRow(c, index, openMenu(c))}
        </div>
      )
    })

  const organized = pinned.length > 0 || folderList.length > 0

  return (
    <>
      {newFolder && (
        <FolderNameInput
          initial=""
          placeholder="Folder name"
          pending={createFolder.isPending}
          error={createFolder.isError ? errorMessage(createFolder.error) : null}
          onSubmit={(name) => void submitNewFolder(name).catch(() => undefined)}
          onCancel={() => {
            createFolder.reset()
            setMoveOnCreate(null)
            setNewFolder(false)
          }}
        />
      )}
      {pinned.length > 0 && (
        <section>
          <SectionHeader icon="pin" label="Pinned" count={pinned.length} drop={dropTarget === 'pinned'} {...dropZone('pinned')} />
          {rows(pinned)}
        </section>
      )}
      {folderList.map((f) => {
        const list = byFolder.get(f.id) ?? []
        const open = !collapsed.has(f.id)
        return (
          <section key={f.id}>
            {renamingFolder === f.id ? (
              <FolderNameInput
                initial={f.name}
                placeholder="Folder name"
                pending={renameFolder.isPending}
                error={renameFolder.isError ? errorMessage(renameFolder.error) : null}
                onSubmit={(name) => {
                  if (name === f.name) return setRenamingFolder(null)
                  renameFolder.mutate({ id: f.id, name }, { onSuccess: () => setRenamingFolder(null) })
                }}
                onCancel={() => {
                  renameFolder.reset()
                  setRenamingFolder(null)
                }}
              />
            ) : (
              <SectionHeader
                icon="folder"
                label={f.name}
                count={list.length}
                open={open}
                onToggle={() => toggle(f.id)}
                drop={dropTarget === f.id}
                {...dropZone(f.id)}
                actions={
                  <>
                    <button
                      className="rounded-md p-1 text-mute transition-colors hover:text-fg"
                      title="Rename folder"
                      onClick={() => {
                        renameFolder.reset()
                        setRenamingFolder(f.id)
                      }}
                    >
                      <Icon name="edit" className="h-3 w-3" />
                    </button>
                    <button
                      className="rounded-md p-1 text-mute transition-colors hover:text-fault"
                      title="Delete folder"
                      onClick={() =>
                        window.confirm(`Delete folder ${f.name}? Its chats are kept.`) && deleteFolder.mutate(f.id)
                      }
                    >
                      <Icon name="trash" className="h-3 w-3" />
                    </button>
                  </>
                }
              />
            )}
            {open &&
              (list.length > 0 ? rows(list) : <div className="px-7 py-1.5 font-mono text-[10.5px] text-dim">Empty — drag chats here.</div>)}
          </section>
        )
      })}
      {organized ? (
        <section>
          <SectionHeader icon="chat" label="Chats" count={rest.length} drop={dropTarget === 'none'} {...dropZone('none')} />
          {rows(rest)}
        </section>
      ) : (
        rows(rest)
      )}
      {(patch.isError || deleteFolder.isError) && (
        <div className="p-2 text-[11.5px] text-fault">{errorMessage(patch.error ?? deleteFolder.error)}</div>
      )}
      {menu && (
        <ChatMenu
          chat={menu.chat}
          x={menu.x}
          y={menu.y}
          folders={folderList}
          onClose={() => setMenu(null)}
          onPin={(pinned) => patch.mutate({ id: menu.chat.id, body: { pinned } })}
          onMove={(folder_id) => patch.mutate({ id: menu.chat.id, body: { folder_id } })}
          onNewFolder={() => {
            createFolder.reset()
            setMoveOnCreate(menu.chat.id)
            setNewFolder(true)
          }}
        />
      )}
    </>
  )
}

function SectionHeader({
  icon,
  label,
  count,
  open,
  onToggle,
  drop,
  actions,
  ...dnd
}: {
  icon: 'pin' | 'folder' | 'chat'
  label: string
  count: number
  open?: boolean
  onToggle?: () => void
  drop: boolean
  actions?: ReactNode
  onDragOver: (e: DragEvent) => void
  onDragLeave: () => void
  onDrop: (e: DragEvent) => void
}) {
  return (
    <div
      {...dnd}
      className={`group/sec mt-1.5 flex items-center rounded-[8px] transition-colors ${
        drop ? 'bg-signal/15 shadow-[inset_0_0_0_1px_#ff5b1a]' : ''
      }`}
    >
      <button
        className="flex min-w-0 flex-1 items-center gap-1.5 px-2.5 py-1.5 text-left text-[12px] font-medium text-mute transition-colors hover:text-fg disabled:cursor-default disabled:hover:text-mute"
        onClick={onToggle}
        disabled={!onToggle}
        title={onToggle ? (open ? `Collapse ${label}` : `Expand ${label}`) : undefined}
      >
        {onToggle && <Icon name={open ? 'chevd' : 'chev'} className="h-3 w-3 shrink-0" strokeWidth={2} />}
        <Icon name={icon} className="h-3 w-3 shrink-0" />
        <span className="truncate">{label}</span>
        <span className="shrink-0 tabular-nums text-dim">{count}</span>
      </button>
      {actions && <div className="hidden shrink-0 items-center pr-1 group-hover/sec:flex">{actions}</div>}
    </div>
  )
}

function FolderNameInput({
  initial,
  placeholder,
  pending,
  error,
  onSubmit,
  onCancel
}: {
  initial: string
  placeholder: string
  pending: boolean
  error: string | null
  onSubmit: (name: string) => void
  onCancel: () => void
}) {
  const [text, setText] = useState(initial)
  return (
    <div className="mt-1.5 px-0.5">
      <div className="flex items-center gap-1.5">
        <Icon name="folder" className="h-3.5 w-3.5 shrink-0 text-mute" />
        <input
          autoFocus
          className={inputClass('no-drag w-full py-1 text-[12px]')}
          placeholder={placeholder}
          value={text}
          disabled={pending}
          onChange={(e) => setText(e.target.value)}
          onBlur={() => !text.trim() && onCancel()}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && text.trim()) onSubmit(text.trim())
            if (e.key === 'Escape') onCancel()
          }}
        />
      </div>
      {error && <div className="px-5 pt-1 text-[11px] text-fault">{error}</div>}
    </div>
  )
}

const MENU_ITEM =
  'flex w-full items-center gap-2 rounded-[7px] px-2.5 py-1.5 text-left text-[12.5px] text-[#c9cbc4] transition-colors hover:bg-tile2 hover:text-fg'

function ChatMenu({
  chat,
  x,
  y,
  folders,
  onClose,
  onPin,
  onMove,
  onNewFolder
}: {
  chat: Chat
  x: number
  y: number
  folders: Folder[]
  onClose: () => void
  onPin: (pinned: boolean) => void
  onMove: (folderId: string | null) => void
  onNewFolder: () => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  const [sub, setSub] = useState(false)
  const [pos, setPos] = useState({ x, y })
  const close = useRef(onClose)
  close.current = onClose

  useEffect(() => {
    const el = ref.current
    if (el) {
      const r = el.getBoundingClientRect()
      setPos({ x: Math.min(x, window.innerWidth - r.width - 8), y: Math.min(y, window.innerHeight - r.height - 8) })
    }
    const down = (e: globalThis.MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) close.current()
    }
    const key = (e: KeyboardEvent) => e.key === 'Escape' && close.current()
    const blur = () => close.current()
    window.addEventListener('mousedown', down)
    window.addEventListener('keydown', key)
    window.addEventListener('blur', blur)
    return () => {
      window.removeEventListener('mousedown', down)
      window.removeEventListener('keydown', key)
      window.removeEventListener('blur', blur)
    }
  }, [x, y])

  const run = (fn: () => void) => () => {
    fn()
    onClose()
  }
  const subLeft = pos.x + 400 > window.innerWidth

  return (
    <div
      ref={ref}
      role="menu"
      style={{ left: pos.x, top: pos.y }}
      className="no-drag fixed z-50 w-[190px] rounded-[10px] border border-line bg-tile p-1 shadow-[0_12px_32px_rgba(0,0,0,0.55)]"
    >
      <button className={MENU_ITEM} onClick={run(() => onPin(!chat.pinned))} onMouseEnter={() => setSub(false)}>
        <Icon name="pin" className="h-3.5 w-3.5" />
        {chat.pinned ? 'Unpin' : 'Pin'}
      </button>
      <div className="relative" onMouseEnter={() => setSub(true)}>
        <button className={MENU_ITEM} onClick={() => setSub((s) => !s)}>
          <Icon name="folder" className="h-3.5 w-3.5" />
          <span className="flex-1">Move to folder</span>
          <Icon name="chev" className="h-3 w-3" />
        </button>
        {sub && (
          <div
            className={`absolute top-0 w-[190px] rounded-[10px] border border-line bg-tile p-1 shadow-[0_12px_32px_rgba(0,0,0,0.55)] ${
              subLeft ? 'right-full mr-1' : 'left-full ml-1'
            }`}
          >
            {folders.map((f) => (
              <button
                key={f.id}
                className={MENU_ITEM}
                disabled={chat.folder_id === f.id}
                onClick={run(() => onMove(f.id))}
              >
                <Icon name={chat.folder_id === f.id ? 'check' : 'folder'} className="h-3.5 w-3.5 shrink-0" />
                <span className="truncate">{f.name}</span>
              </button>
            ))}
            {folders.length > 0 && <div className="my-1 h-px bg-line" />}
            <button className={MENU_ITEM} onClick={run(onNewFolder)}>
              <Icon name="plus" className="h-3.5 w-3.5" />
              New folder…
            </button>
            {chat.folder_id && (
              <button className={MENU_ITEM} onClick={run(() => onMove(null))}>
                <Icon name="x" className="h-3.5 w-3.5" />
                Remove from folder
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
