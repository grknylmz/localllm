import type { ReactNode } from 'react'
import { Icon, type IconName } from '../Icon'

/**
 * Icon action under a message. The label is screen-reader text unless `showLabel` (e.g. "Copied"
 * feedback); `title` carries the tooltip and keyboard hint.
 */
export function MessageAction({
  onClick,
  title,
  icon,
  danger = false,
  disabled = false,
  showLabel = false,
  children
}: {
  onClick: () => void
  title: string
  icon: IconName
  danger?: boolean
  disabled?: boolean
  showLabel?: boolean
  children: ReactNode
}) {
  return (
    <button
      type="button"
      className={`inline-flex h-7 items-center gap-1.5 rounded-lg px-1.5 text-mute transition-colors hover:bg-white/[0.06] disabled:cursor-not-allowed disabled:text-dim disabled:hover:bg-transparent ${
        danger ? 'hover:text-fault' : 'hover:text-fg'
      }`}
      onClick={onClick}
      title={title}
      disabled={disabled}
    >
      <Icon name={icon} className="h-[15px] w-[15px]" />
      <span className={showLabel ? 'pr-0.5 text-[12px]' : 'sr-only'}>{children}</span>
    </button>
  )
}

/** Delete with a confirmation dialog, like deleting a chat. */
export function DeleteMessageAction({ onDelete, disabled = false }: { onDelete: () => void; disabled?: boolean }) {
  return (
    <MessageAction icon="trash" danger disabled={disabled} title="Delete message" onClick={() => window.confirm('Delete this message?') && onDelete()}>
      Delete
    </MessageAction>
  )
}

/** Hover action row under a user message: Edit and Delete. */
export function UserMessageActions({
  onEdit,
  onDelete,
  disabled = false
}: {
  onEdit?: () => void
  onDelete?: () => void
  disabled?: boolean
}) {
  if (!onEdit && !onDelete) return null
  return (
    <div className="mt-1 flex items-center justify-end gap-0.5 opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100">
      {onEdit && (
        <MessageAction icon="edit" disabled={disabled} title="Edit message" onClick={onEdit}>
          Edit
        </MessageAction>
      )}
      {onDelete && <DeleteMessageAction disabled={disabled} onDelete={onDelete} />}
    </div>
  )
}
