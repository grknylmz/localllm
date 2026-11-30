import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { Icon } from './Icon'

/** Pill control in the composer toolbar (toggles, menus, the model picker). */
export const CHIP =
  'inline-flex h-8 shrink-0 select-none items-center gap-1.5 rounded-full px-3 text-[12.5px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-line2'

/** Ink of a composer chip: accent when on/open, muted otherwise. */
export function chipTone(on: boolean, open = false): string {
  if (on) return 'bg-live/10 text-live hover:bg-live/15'
  return open ? 'bg-white/[0.07] text-fg' : 'text-[#b4b6af] hover:bg-white/[0.06] hover:text-fg'
}

/** Composer option as a pill around a real `<input type="checkbox" name>`: accent tint when checked. */
export function ToggleChip({
  name,
  label,
  icon,
  checked,
  disabled = false,
  title,
  onChange,
  children
}: {
  name: string
  label: string
  icon: ReactNode
  checked: boolean
  disabled?: boolean
  title?: string
  onChange: (checked: boolean) => void
  children?: ReactNode
}) {
  return (
    <label
      title={title}
      className={`${CHIP} has-[:focus-visible]:ring-1 has-[:focus-visible]:ring-line2 ${chipTone(checked)} ${
        disabled ? 'cursor-not-allowed opacity-45' : 'cursor-pointer'
      }`}
    >
      <input
        type="checkbox"
        name={name}
        className="sr-only"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
      />
      {icon}
      {label}
      {children}
    </label>
  )
}

/**
 * Prompt box: a rounded card with an auto-growing textarea, then a toolbar with the optional
 * `actions` (attach, tools…) on the left and the round Send / Stop button on the right. Enter
 * sends, Shift+Enter inserts a newline. `top` renders above the input (attachment chips).
 */
export function Composer({
  disabled,
  streaming,
  placeholder,
  onSend,
  onStop,
  actions,
  top,
  allowEmpty = false,
  autoFocus = false
}: {
  disabled: boolean
  streaming: boolean
  placeholder: string
  onSend: (text: string) => void
  /** Shown as the Stop button while `streaming`. */
  onStop?: () => void
  actions?: ReactNode
  top?: ReactNode
  allowEmpty?: boolean
  autoFocus?: boolean
}) {
  const [text, setText] = useState('')
  const ref = useRef<HTMLTextAreaElement>(null)

  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, 240)}px`
  }, [text])

  const canSend = !disabled && !streaming && (allowEmpty || text.trim().length > 0)

  function submit() {
    if (!canSend) return
    onSend(text)
    setText('')
  }

  return (
    <div
      className="cursor-text rounded-[26px] border border-white/[0.06] bg-[#1a1c19] shadow-[0_18px_50px_-12px_rgba(0,0,0,0.6)] transition-colors focus-within:border-white/[0.12]"
      onMouseDown={(e) => {
        // Clicks on empty composer space focus the textarea; controls keep their own focus.
        if (!(e.target as HTMLElement).closest('button, a, label, input, textarea, [role=menu], [role=dialog], [role=listbox]')) {
          e.preventDefault()
          ref.current?.focus()
        }
      }}
    >
      {top}
      <div className="px-5 pb-1 pt-4">
        <textarea
          ref={ref}
          rows={1}
          autoFocus={autoFocus}
          className="block max-h-60 min-h-[26px] w-full resize-none bg-transparent text-[15px] leading-[26px] text-fg placeholder:text-mute focus:outline-none"
          placeholder={placeholder}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault()
              submit()
            }
          }}
        />
      </div>
      <div className="flex cursor-default items-center gap-0.5 px-2.5 pb-2.5 pt-1.5">
        {actions}
        <div className="ml-auto flex shrink-0 items-center pl-1">
          {streaming && onStop ? (
            <button
              type="button"
              onClick={onStop}
              title="Stop generating"
              className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-fg text-[#090a09] transition hover:bg-white"
            >
              <span className="h-3 w-3 rounded-[3px] bg-current" aria-hidden="true" />
              <span className="sr-only">Stop</span>
            </button>
          ) : (
            <button
              type="button"
              aria-label="Send"
              title="Send (↵) · new line (⇧↵)"
              disabled={!canSend}
              onClick={submit}
              className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-live text-[#090a09] transition hover:brightness-110 disabled:cursor-not-allowed disabled:bg-white/[0.07] disabled:text-mute disabled:hover:brightness-100"
            >
              <Icon name="up" className="h-[18px] w-[18px]" strokeWidth={2.2} />
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
