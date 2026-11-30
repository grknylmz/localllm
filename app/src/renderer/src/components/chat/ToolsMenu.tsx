import { useRef, useState, type ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { useDismiss, usePlacement } from '../../lib/hooks'
import { useCollections } from '../../lib/knowledge'
import type { Params } from '../../types'
import { CHIP, chipTone } from '../Composer'
import { Icon } from '../Icon'
import { MCP_STATUS_LED, useMcpServers } from '../settings/McpSection'
import { ToolGlyph, useRlyStatus } from '../ToolTrace'
import { Led, Spinner } from '../ui'

export type ToolKey =
  | 'notes'
  | 'web_search'
  | 'browser'
  | 'mcp_servers'
  | 'collections'
  | 'workspace'
  | 'workspace_access'
  | 'tool_approval'

const ROW = 'flex items-center gap-3 rounded-xl px-3 py-2 text-[13px]'
const LINK = 'text-[12px] text-mute underline decoration-dim underline-offset-2 hover:text-fg'
const CHECK = 'h-4 w-4 shrink-0 accent-live'

/**
 * Composer "Tools" popover grouping the per-chat tool params: session notes, web search, browser
 * (rly), the workspace folder, MCP servers and knowledge collections; `onSettings` opens the tool
 * behaviour settings. The menu stays mounted while closed so its checkboxes keep their `name`s in
 * the DOM.
 */
export function ToolsMenu({
  params,
  onChange,
  onSettings
}: {
  params: Params
  onChange: (key: ToolKey, value: boolean | string[] | string | null) => void
  onSettings?: () => void
}) {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  const rly = useRlyStatus()
  const servers = useMcpServers()
  const collections = useCollections()
  useDismiss(ref, open, () => setOpen(false))
  const placement = usePlacement(ref, open)

  const rlyConnected = rly.data?.connected ?? false
  const web = params.web_search === true
  const browser = params.browser === true
  const mcpIds = params.mcp_servers ?? []
  const allServers = servers.data ?? []
  const shownServers = allServers.filter((s) => s.enabled || mcpIds.includes(s.id))
  const activeServers = allServers.filter((s) => s.enabled && mcpIds.includes(s.id))
  const colIds = Array.isArray(params.collections) ? params.collections.filter((x): x is string => typeof x === 'string') : []
  const allCollections = collections.data ?? []
  const activeCollections = allCollections.filter((c) => colIds.includes(c.id))
  const workspace = typeof params.workspace === 'string' && params.workspace ? params.workspace : null
  const wsName = workspace?.split('/').filter(Boolean).pop() ?? workspace
  const access = params.workspace_access === 'read' ? 'read' : 'edit'

  const active = [
    workspace && `Workspace ${wsName}${access === 'read' ? ' (read only)' : ''}`,
    web && 'Web search',
    browser && 'Browser',
    ...activeServers.map((s) => `MCP ${s.name}`),
    ...activeCollections.map((c) => `Knowledge ${c.name}`)
  ].filter((x): x is string => !!x)
  const on = active.length > 0

  // Ids of deleted servers/collections are dropped on the way.
  function toggleServer(id: string, checked: boolean) {
    onChange('mcp_servers', allServers.filter((s) => (s.id === id ? checked : mcpIds.includes(s.id))).map((s) => s.id))
  }
  function toggleCollection(id: string, checked: boolean) {
    onChange('collections', allCollections.filter((c) => (c.id === id ? checked : colIds.includes(c.id))).map((c) => c.id))
  }
  async function chooseFolder() {
    const [dir] = await window.localllm.pickFolder()
    if (dir) onChange('workspace', dir)
  }

  return (
    <div ref={ref} className="relative shrink-0">
      <button
        type="button"
        aria-expanded={open}
        aria-haspopup="menu"
        title={
          on
            ? `On for this chat: ${active.join(', ')}`
            : 'Tools for this chat: session notes, workspace, web search, browser, MCP servers, knowledge'
        }
        onClick={() => setOpen((o) => !o)}
        className={`${CHIP} ${chipTone(on, open)}`}
      >
        <Icon name="code" className="h-[15px] w-[15px]" />
        Tools
        {on && <span className="rounded-full bg-live/15 px-1.5 text-[11px] tabular-nums">{active.length}</span>}
      </button>
      <div
        role="menu"
        data-tools-menu
        hidden={!open}
        style={{ maxHeight: Math.min(520, placement.maxHeight) }}
        className={`absolute left-0 z-40 w-[340px] overflow-y-auto rounded-2xl border border-white/[0.08] bg-[#151714] p-1.5 shadow-[0_24px_60px_-10px_rgba(0,0,0,0.7)] ${
          placement.below ? 'top-full mt-2' : 'bottom-full mb-2'
        }`}
      >
        <SectionHead>This chat</SectionHead>
        <label
          className={`${ROW} cursor-pointer hover:bg-white/[0.04]`}
          title="Let the model keep notes for this chat (facts, decisions, todos) that stay in view after old messages are dropped"
        >
          <Icon name="pin" className="h-4 w-4 text-mute" />
          <span className="min-w-0 flex-1 truncate text-fg">Session notes</span>
          <input
            type="checkbox"
            name="notes"
            className={CHECK}
            checked={params.notes !== false}
            onChange={(e) => onChange('notes', e.target.checked)}
          />
        </label>
        <label className={`${ROW} cursor-pointer hover:bg-white/[0.04]`} title="Let the model search the web and read pages; answers cite their sources">
          <ToolGlyph name="globe" className="h-4 w-4 text-mute" />
          <span className="min-w-0 flex-1 truncate text-fg">Web search</span>
          <input type="checkbox" name="web_search" className={CHECK} checked={web} onChange={(e) => onChange('web_search', e.target.checked)} />
        </label>
        <label
          className={`${ROW} ${rlyConnected || browser ? 'cursor-pointer hover:bg-white/[0.04]' : 'cursor-not-allowed'}`}
          title={
            rlyConnected
              ? `Let the model drive your Chrome through rly (${rly.data?.session ?? 'connected'})`
              : 'Connect an rly session in Settings → Browser'
          }
        >
          <ToolGlyph name="browser" className="h-4 w-4 text-mute" />
          <span className={`min-w-0 flex-1 truncate ${rlyConnected || browser ? 'text-fg' : 'text-mute'}`}>
            Browser <span className="text-[11px] text-mute">via rly</span>
          </span>
          {rlyConnected ? (
            <Led color="live" />
          ) : (
            <Link to="/settings" className={LINK}>
              Connect
            </Link>
          )}
          <input
            type="checkbox"
            name="browser"
            className={CHECK}
            checked={browser}
            disabled={!rlyConnected && !browser}
            onChange={(e) => onChange('browser', e.target.checked)}
          />
        </label>

        <SectionHead>Workspace</SectionHead>
        {workspace ? (
          <div className={ROW} data-workspace title={workspace}>
            <Icon name="folder" className="h-4 w-4 text-mute" />
            <span className="min-w-0 flex-1 truncate text-fg">{wsName}</span>
            <button type="button" className={LINK} onClick={() => void chooseFolder()}>
              Change
            </button>
            <button type="button" className={LINK} onClick={() => onChange('workspace', null)}>
              Clear
            </button>
          </div>
        ) : (
          <button
            type="button"
            data-workspace-pick
            className={`${ROW} w-full cursor-pointer text-mute hover:bg-white/[0.04] hover:text-fg`}
            onClick={() => void chooseFolder()}
          >
            <Icon name="folder" className="h-4 w-4 text-mute" />
            Choose folder…
          </button>
        )}
        {workspace && (
          <div data-workspace-access role="radiogroup" aria-label="Workspace access" className="flex gap-1 px-3 pb-1">
            {(['read', 'edit'] as const).map((mode) => (
              <label
                key={mode}
                className={`flex-1 cursor-pointer rounded-lg border px-2 py-1 text-center text-[12px] ${
                  access === mode ? 'border-live/40 bg-live/10 text-fg' : 'border-white/[0.08] text-mute hover:text-fg'
                }`}
              >
                <input
                  type="radio"
                  name="workspace_access"
                  value={mode}
                  className="sr-only"
                  checked={access === mode}
                  onChange={() => onChange('workspace_access', mode)}
                />
                {mode === 'read' ? 'Read only' : 'Read & edit'}
              </label>
            ))}
          </div>
        )}
        <Empty>
          {workspace && access === 'read'
            ? 'The model can read the files here, including PDF, Word, PowerPoint and Excel, but cannot change them.'
            : 'The model can read (including PDF, Word, PowerPoint and Excel) and edit files here and run commands in it.'}
        </Empty>

        <SectionHead manage={{ to: '/settings', label: 'Manage' }}>MCP servers</SectionHead>
        {servers.isPending && <Pending />}
        {servers.data && shownServers.length === 0 && <Empty>No enabled MCP servers yet.</Empty>}
        {shownServers.map((s) => (
          <label
            key={s.id}
            className={`${ROW} cursor-pointer hover:bg-white/[0.04] ${s.enabled ? '' : 'opacity-50'}`}
            title={s.enabled ? (s.error ?? undefined) : `${s.name} is disabled in Settings`}
          >
            <ToolGlyph name="plug" className="h-4 w-4 text-mute" />
            <span className="min-w-0 flex-1 truncate text-fg">{s.name}</span>
            {s.tools && <span className="text-[12px] tabular-nums text-mute">{s.tools.length} tools</span>}
            {!s.enabled && <span className="text-[11px] text-mute">Off</span>}
            <Led color={MCP_STATUS_LED[s.status]} />
            <input
              type="checkbox"
              name={`mcp:${s.name}`}
              className={CHECK}
              checked={mcpIds.includes(s.id)}
              onChange={(e) => toggleServer(s.id, e.target.checked)}
            />
          </label>
        ))}

        <SectionHead manage={{ to: '/knowledge', label: 'Manage' }}>Knowledge</SectionHead>
        {collections.isPending && <Pending />}
        {collections.data && allCollections.length === 0 && <Empty>No collections yet.</Empty>}
        {allCollections.map((c) => (
          <label key={c.id} className={`${ROW} cursor-pointer hover:bg-white/[0.04]`}>
            <Icon name="book" className="h-4 w-4 text-mute" />
            <span className="min-w-0 flex-1 truncate text-fg">{c.name}</span>
            <span className="text-[12px] tabular-nums text-mute">{c.chunks} chunks</span>
            {c.pending > 0 && <Led color="warn" pulse />}
            <input
              type="checkbox"
              name={`collection:${c.name}`}
              className={CHECK}
              checked={colIds.includes(c.id)}
              onChange={(e) => toggleCollection(c.id, e.target.checked)}
            />
          </label>
        ))}

        {onSettings && (
          <>
            <div className="mx-2 my-1.5 border-t border-white/[0.06]" />
            <button
              type="button"
              data-tool-behavior
              className={`${ROW} w-full text-mute hover:bg-white/[0.04] hover:text-fg`}
              onClick={() => {
                setOpen(false)
                onSettings()
              }}
            >
              <Icon name="settings" className="h-4 w-4" />
              <span className="flex-1 text-left">Tool behavior &amp; limits</span>
              <Icon name="chev" className="h-3.5 w-3.5" />
            </button>
          </>
        )}
      </div>
    </div>
  )
}

function SectionHead({ children, manage }: { children: ReactNode; manage?: { to: string; label: string } }) {
  return (
    <div className="flex items-center px-3 pb-1 pt-3 text-[11px] font-semibold uppercase tracking-[0.1em] text-mute first:pt-1.5">
      <span className="flex-1">{children}</span>
      {manage && (
        <Link to={manage.to} className="font-normal normal-case tracking-normal underline decoration-dim underline-offset-2 hover:text-fg">
          {manage.label}
        </Link>
      )}
    </div>
  )
}

function Pending() {
  return (
    <div className="px-3 py-2">
      <Spinner className="h-3 w-3" />
    </div>
  )
}

function Empty({ children }: { children: ReactNode }) {
  return <div className="px-3 pb-1.5 pt-0.5 text-[12px] leading-snug text-mute">{children}</div>
}
