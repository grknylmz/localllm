import { useEffect, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react'

export interface SidePanelState {
  open: boolean
  setOpen: (open: boolean) => void
  width: number
  setWidth: (width: number) => void
  initial: number
  min: number
  max: number
}

/** Open state (under `key`, `'0'` = closed) and width (under `${key}.width`) of a side panel, kept
 *  in localStorage. */
export function useSidePanel(key: string, initial: number, min: number, max: number): SidePanelState {
  const [open, setOpen] = useState(() => localStorage.getItem(key) !== '0')
  const [width, setWidth] = useState(() => {
    const saved = Number(localStorage.getItem(`${key}.width`))
    return saved >= min && saved <= max ? saved : initial
  })
  useEffect(() => localStorage.setItem(key, open ? '1' : '0'), [key, open])
  useEffect(() => localStorage.setItem(`${key}.width`, String(width)), [key, width])
  return { open, setOpen, width, setWidth, initial, min, max }
}

/** Dragging the edge this far below `min` collapses the panel. */
const COLLAPSE_SLACK = 80
const KEY_STEP = 16

/**
 * A fixed-width column with a drag handle in the gap on its inner edge: `side` is where the panel
 * sits relative to the content. Dragging resizes within [min, max]; dragging well past `min`
 * collapses it; double-click restores the default width; arrow keys nudge it.
 */
export function SidePanel({ panel, side, children }: { panel: SidePanelState; side: 'left' | 'right'; children: ReactNode }) {
  const [dragging, setDragging] = useState(false)
  const sign = side === 'left' ? 1 : -1

  function onPointerDown(e: PointerEvent<HTMLDivElement>) {
    if (e.button !== 0) return
    e.preventDefault()
    const handle = e.currentTarget
    handle.setPointerCapture(e.pointerId)
    const startX = e.clientX
    const startWidth = panel.width
    setDragging(true)
    document.body.style.cursor = 'col-resize'
    const raw = (ev: globalThis.PointerEvent) => startWidth + (ev.clientX - startX) * sign
    const move = (ev: globalThis.PointerEvent) => panel.setWidth(Math.min(panel.max, Math.max(panel.min, raw(ev))))
    const up = (ev: globalThis.PointerEvent) => {
      handle.removeEventListener('pointermove', move)
      handle.removeEventListener('pointerup', up)
      handle.removeEventListener('pointercancel', up)
      document.body.style.cursor = ''
      setDragging(false)
      if (raw(ev) < panel.min - COLLAPSE_SLACK) {
        panel.setWidth(startWidth)
        panel.setOpen(false)
      }
    }
    handle.addEventListener('pointermove', move)
    handle.addEventListener('pointerup', up)
    handle.addEventListener('pointercancel', up)
  }

  function onKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    const delta = e.key === 'ArrowRight' ? KEY_STEP : e.key === 'ArrowLeft' ? -KEY_STEP : 0
    if (!delta) return
    e.preventDefault()
    panel.setWidth(Math.min(panel.max, Math.max(panel.min, panel.width + delta * sign)))
  }

  return (
    <div className="relative flex min-h-0 shrink-0" style={{ width: panel.width }}>
      {children}
      <div
        role="separator"
        aria-orientation="vertical"
        aria-valuemin={panel.min}
        aria-valuemax={panel.max}
        aria-valuenow={panel.width}
        aria-label="Resize panel"
        title="Drag to resize · double-click to reset"
        tabIndex={0}
        onPointerDown={onPointerDown}
        onDoubleClick={() => panel.setWidth(panel.initial)}
        onKeyDown={onKeyDown}
        className={`no-drag group absolute inset-y-0 z-10 flex w-3 cursor-col-resize justify-center focus:outline-none ${
          side === 'left' ? '-right-3' : '-left-3'
        }`}
      >
        <i
          className={`my-3 block w-[2px] rounded-full transition-colors group-hover:bg-signal/60 group-focus-visible:bg-signal/60 ${
            dragging ? 'bg-signal' : 'bg-transparent'
          }`}
        />
      </div>
    </div>
  )
}
