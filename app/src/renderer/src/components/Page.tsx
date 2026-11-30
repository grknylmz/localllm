import type { ReactNode } from 'react'

/** Page title row: bold title, optional mono subtitle, actions pushed right. */
export function PageHeader({ title, subtitle, children }: { title: string; subtitle?: ReactNode; children?: ReactNode }) {
  return (
    <header className="relative z-10 flex shrink-0 items-end gap-4 px-1 pb-1 pt-1.5">
      <h1 className="text-[28px] font-bold leading-none tracking-[-0.04em]">{title}</h1>
      {subtitle && <span className="hud-label pb-0.5">{subtitle}</span>}
      <div className="no-drag ml-auto flex items-center gap-2">{children}</div>
    </header>
  )
}
