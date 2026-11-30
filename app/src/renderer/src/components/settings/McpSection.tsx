import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { api, errorMessage } from '../../api'
import type { McpImportResult, McpServer, Settings, ToolApprovalMode } from '../../types'
import { Icon } from '../Icon'
import { ToolGlyph } from '../ToolTrace'
import { Badge, Button, ErrorText, Led, Spinner, Switch, Tile, TileLabel, inputClass } from '../ui'

/** `GET /api/mcp/servers`, shared by Settings and the composer's MCP menu. */
export function useMcpServers() {
  return useQuery({
    queryKey: ['mcp-servers'],
    queryFn: () => api.get<McpServer[]>('/api/mcp/servers'),
    // Status changes when server processes exit; listing is cheap (no connection attempts).
    refetchInterval: 10_000
  })
}

export const MCP_STATUS_LED: Record<McpServer['status'], 'live' | 'fault' | 'off'> = {
  connected: 'live',
  error: 'fault',
  idle: 'off'
}

const APPROVAL_MODES: { mode: ToolApprovalMode; label: string; hint: string }[] = [
  {
    mode: 'ask',
    label: 'Ask',
    hint: 'Ask before browser and MCP tools, workspace edits and commands run; web search, page reads and workspace reads run freely.'
  },
  { mode: 'always', label: 'Always', hint: 'Ask before every tool call, including web search and page reads.' },
  { mode: 'never', label: 'Never', hint: 'Run every tool call without asking.' }
]

/** Splits a command line like a shell: whitespace separates, quotes group, backslash escapes. */
function shellSplit(line: string): string[] {
  const out: string[] = []
  let cur = ''
  let quote: '"' | "'" | null = null
  let started = false
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (quote) {
      if (c === quote) quote = null
      else if (c === '\\' && quote === '"' && i + 1 < line.length) cur += line[++i]
      else cur += c
    } else if (c === '"' || c === "'") {
      quote = c
      started = true
    } else if (c === '\\' && i + 1 < line.length) {
      cur += line[++i]
      started = true
    } else if (/\s/.test(c)) {
      if (started) out.push(cur)
      cur = ''
      started = false
    } else {
      cur += c
      started = true
    }
  }
  if (started) out.push(cur)
  return out
}

/** Arguments: one per line, or a single line split like a shell. */
function parseArgs(text: string): string[] {
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean)
  return lines.length === 1 ? shellSplit(lines[0]) : lines
}

/** `KEY=VALUE` (env) or `Name: value` (headers) lines; `#` comments and blanks are skipped. */
function parsePairs(text: string, sep: '=' | ':', what: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const at = line.indexOf(sep)
    if (at <= 0) throw new Error(`${what} line “${line}” needs ${sep === '=' ? 'KEY=VALUE' : 'Name: value'}`)
    out[line.slice(0, at).trim()] = line.slice(at + 1).trim()
  }
  return out
}

interface Draft {
  name: string
  transport: 'stdio' | 'http'
  command: string
  args: string
  env: string
  url: string
  headers: string
}

const emptyDraft: Draft = { name: '', transport: 'stdio', command: '', args: '', env: '', url: '', headers: '' }

function draftOf(s: McpServer): Draft {
  return {
    name: s.name,
    transport: s.transport,
    command: s.command ?? '',
    args: s.args.join('\n'),
    env: Object.entries(s.env).map(([k, v]) => `${k}=${v}`).join('\n'),
    url: s.url ?? '',
    headers: Object.entries(s.headers).map(([k, v]) => `${k}: ${v}`).join('\n')
  }
}

/** Request body for create / update; throws on malformed env or header lines. */
function bodyOf(d: Draft) {
  if (d.transport === 'http') {
    return { name: d.name.trim(), transport: d.transport, url: d.url.trim(), headers: parsePairs(d.headers, ':', 'Header') }
  }
  let command = d.command.trim()
  let args = parseArgs(d.args)
  // A whole command line pasted into Command: `npx -y @modelcontextprotocol/server-everything`.
  if (args.length === 0 && /\s/.test(command)) {
    const parts = shellSplit(command)
    command = parts[0] ?? ''
    args = parts.slice(1)
  }
  return { name: d.name.trim(), transport: d.transport, command, args, env: parsePairs(d.env, '=', 'Environment') }
}

const fieldLabel = 'w-20 shrink-0 font-mono text-[11px] tracking-[0.06em] text-mute'
/** Label beside a textarea: aligned with its first line. */
const areaLabel = `${fieldLabel} pt-1.5`

function ServerForm({ initial, onDone }: { initial: McpServer | null; onDone: () => void }) {
  const qc = useQueryClient()
  const [d, setD] = useState<Draft>(initial ? draftOf(initial) : emptyDraft)
  const [error, setError] = useState<string | null>(null)
  const set = (patch: Partial<Draft>) => setD((prev) => ({ ...prev, ...patch }))

  const save = useMutation({
    mutationFn: () => {
      const body = bodyOf(d)
      return initial ? api.patch<McpServer>(`/api/mcp/servers/${initial.id}`, body) : api.post<McpServer>('/api/mcp/servers', body)
    },
    onMutate: () => setError(null),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['mcp-servers'] })
      onDone()
    },
    onError: (err) => setError(errorMessage(err))
  })

  const ready = d.name.trim() !== '' && (d.transport === 'stdio' ? d.command.trim() !== '' : d.url.trim() !== '')

  return (
    <form
      data-mcp-form
      className="space-y-2.5 rounded-lg border border-line2 bg-[#0b0c0b]/60 p-3"
      onSubmit={(e) => {
        e.preventDefault()
        if (ready) save.mutate()
      }}
    >
      <div className="font-mono text-[10px] uppercase tracking-[0.12em] text-mute">{initial ? `Edit ${initial.name}` : 'Add server'}</div>
      <div className="flex items-center gap-2">
        <span className={fieldLabel}>Name</span>
        <input
          className={inputClass('min-w-0 flex-1 font-mono')}
          placeholder="everything"
          value={d.name}
          maxLength={32}
          onChange={(e) => set({ name: e.target.value })}
          autoComplete="off"
          spellCheck={false}
        />
      </div>
      <div className="flex items-center gap-2">
        <span className={fieldLabel}>Transport</span>
        <div className="flex overflow-hidden rounded-lg border border-line2">
          {(['stdio', 'http'] as const).map((t) => (
            <button
              key={t}
              type="button"
              aria-pressed={d.transport === t}
              onClick={() => set({ transport: t })}
              className={`px-3 py-1 font-mono text-[11px] tracking-[0.04em] transition-colors ${
                d.transport === t ? 'bg-signal/15 text-signal' : 'text-mute hover:text-fg'
              }`}
            >
              {t === 'stdio' ? 'Local (stdio)' : 'HTTP'}
            </button>
          ))}
        </div>
      </div>
      {d.transport === 'stdio' ? (
        <>
          <div className="flex items-center gap-2">
            <span className={fieldLabel}>Command</span>
            <input
              className={inputClass('min-w-0 flex-1 font-mono')}
              placeholder="npx -y @modelcontextprotocol/server-everything"
              value={d.command}
              onChange={(e) => set({ command: e.target.value })}
              autoComplete="off"
              spellCheck={false}
            />
          </div>
          <div className="flex items-start gap-2">
            <span className={areaLabel}>Arguments</span>
            <textarea
              className={inputClass('min-h-[56px] min-w-0 flex-1 resize-y font-mono text-[12px]')}
              placeholder={'One per line, or a single line split like a shell\n-y\n@modelcontextprotocol/server-everything'}
              value={d.args}
              onChange={(e) => set({ args: e.target.value })}
              spellCheck={false}
            />
          </div>
          <div className="flex items-start gap-2">
            <span className={areaLabel}>Env</span>
            <textarea
              className={inputClass('min-h-[44px] min-w-0 flex-1 resize-y font-mono text-[12px]')}
              placeholder="KEY=VALUE, one per line"
              value={d.env}
              onChange={(e) => set({ env: e.target.value })}
              spellCheck={false}
            />
          </div>
        </>
      ) : (
        <>
          <div className="flex items-center gap-2">
            <span className={fieldLabel}>URL</span>
            <input
              className={inputClass('min-w-0 flex-1 font-mono')}
              placeholder="https://example.com/mcp"
              value={d.url}
              onChange={(e) => set({ url: e.target.value })}
              autoComplete="off"
              spellCheck={false}
            />
          </div>
          <div className="flex items-start gap-2">
            <span className={areaLabel}>Headers</span>
            <textarea
              className={inputClass('min-h-[44px] min-w-0 flex-1 resize-y font-mono text-[12px]')}
              placeholder="Authorization: Bearer …, one per line"
              value={d.headers}
              onChange={(e) => set({ headers: e.target.value })}
              spellCheck={false}
            />
          </div>
        </>
      )}
      {error && <ErrorText>{error}</ErrorText>}
      <div className="flex justify-end gap-2">
        <Button type="button" size="sm" variant="ghost" onClick={onDone}>
          Cancel
        </Button>
        <Button type="submit" size="sm" variant="primary" disabled={!ready || save.isPending}>
          {initial ? 'Save server' : 'Add server'}
        </Button>
      </div>
    </form>
  )
}

function ImportForm({ onDone }: { onDone: () => void }) {
  const qc = useQueryClient()
  const [text, setText] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<McpImportResult | null>(null)

  const run = useMutation({
    mutationFn: () => {
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      } catch (err) {
        throw new Error(`Not valid JSON: ${errorMessage(err)}`)
      }
      return api.post<McpImportResult>('/api/mcp/import', parsed)
    },
    onMutate: () => {
      setError(null)
      setResult(null)
    },
    onSuccess: (r) => {
      setResult(r)
      void qc.invalidateQueries({ queryKey: ['mcp-servers'] })
      if (r.skipped.length === 0) {
        setText('')
        onDone()
      }
    },
    onError: (err) => setError(errorMessage(err))
  })

  return (
    <form
      data-mcp-import
      className="space-y-2.5 rounded-lg border border-line2 bg-[#0b0c0b]/60 p-3"
      onSubmit={(e) => {
        e.preventDefault()
        if (text.trim()) run.mutate()
      }}
    >
      <div className="font-mono text-[10px] uppercase tracking-[0.12em] text-mute">Import JSON</div>
      <textarea
        className={inputClass('min-h-[120px] w-full resize-y font-mono text-[12px]')}
        placeholder={'Paste a Claude Desktop config:\n{ "mcpServers": { "everything": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-everything"] } } }'}
        value={text}
        onChange={(e) => setText(e.target.value)}
        spellCheck={false}
      />
      {result && (
        <div className="space-y-1 font-mono text-[11px] leading-snug">
          {result.created.length > 0 && (
            <div className="text-live">Added {result.created.map((s) => s.name).join(', ')}</div>
          )}
          {result.skipped.map((s) => (
            <div key={s.name} className="text-warn">
              Skipped {s.name}: {s.reason}
            </div>
          ))}
        </div>
      )}
      {error && <ErrorText>{error}</ErrorText>}
      <div className="flex justify-end gap-2">
        <Button type="button" size="sm" variant="ghost" onClick={onDone}>
          {result ? 'Close' : 'Cancel'}
        </Button>
        <Button type="submit" size="sm" variant="primary" disabled={!text.trim() || run.isPending}>
          Import servers
        </Button>
      </div>
    </form>
  )
}

function ServerRow({ server, onEdit }: { server: McpServer; onEdit: () => void }) {
  const qc = useQueryClient()
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [showTools, setShowTools] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const refresh = () => void qc.invalidateQueries({ queryKey: ['mcp-servers'] })
  const patch = useMutation({
    mutationFn: (body: Partial<Pick<McpServer, 'enabled' | 'auto_approve'>>) => api.patch<McpServer>(`/api/mcp/servers/${server.id}`, body),
    onMutate: () => setError(null),
    onSuccess: refresh,
    onError: (err) => setError(errorMessage(err))
  })
  const test = useMutation({
    mutationFn: () => api.post<McpServer>(`/api/mcp/servers/${server.id}/test`),
    onMutate: () => setError(null),
    onSuccess: () => {
      setShowTools(true)
      refresh()
    },
    onError: (err) => {
      setError(errorMessage(err))
      refresh()
    }
  })
  const remove = useMutation({
    mutationFn: () => api.del(`/api/mcp/servers/${server.id}`),
    onSuccess: refresh,
    onError: (err) => setError(errorMessage(err))
  })

  const target = server.transport === 'stdio' ? [server.command, ...server.args].join(' ') : (server.url ?? '')
  const shownError = error ?? (server.status === 'error' ? server.error : null)

  return (
    <div data-mcp-server={server.name} data-status={server.status} className="border-t border-dashed border-[#22251f] py-2.5 first:border-t-0">
      <div className="flex items-center gap-2.5">
        <Led color={MCP_STATUS_LED[server.status]} pulse={test.isPending} />
        <span className={`font-mono text-[13px] ${server.enabled ? 'text-fg' : 'text-mute'}`}>{server.name}</span>
        <Badge>{server.transport === 'stdio' ? 'stdio' : 'http'}</Badge>
        {server.tools && (
          <button
            type="button"
            className="font-mono text-[10.5px] tracking-[0.04em] text-mute hover:text-fg"
            onClick={() => setShowTools((o) => !o)}
            aria-expanded={showTools}
          >
            {server.tools.length} tool{server.tools.length === 1 ? '' : 's'} {showTools ? '[−]' : '[+]'}
          </button>
        )}
        <div className="ml-auto flex items-center gap-3">
          <label className="flex items-center gap-1.5 font-mono text-[10.5px] tracking-[0.04em] text-mute">
            <Switch
              on={server.auto_approve}
              disabled={patch.isPending}
              label={`Run ${server.name} tools without asking`}
              onChange={(on) => patch.mutate({ auto_approve: on })}
            />
            Auto-approve
          </label>
          <label className="flex items-center gap-1.5 font-mono text-[10.5px] tracking-[0.04em] text-mute">
            <Switch
              on={server.enabled}
              disabled={patch.isPending}
              label={server.enabled ? `Disable ${server.name} (stops it)` : `Enable ${server.name}`}
              onChange={(on) => patch.mutate({ enabled: on })}
            />
            Enabled
          </label>
        </div>
      </div>
      <div className="mt-1 flex items-center gap-2 pl-[17px]">
        <code className="min-w-0 flex-1 truncate font-mono text-[11px] text-mute" title={target}>
          {target}
        </code>
        <Button size="sm" variant="ghost" onClick={() => test.mutate()} disabled={test.isPending} title={`Connect to ${server.name} and list its tools`}>
          {test.isPending ? <Spinner className="h-3 w-3" /> : <Icon name="refresh" className="h-3.5 w-3.5" />}
          {test.isPending ? 'Connecting…' : 'Test'}
        </Button>
        <Button size="sm" variant="ghost" onClick={onEdit} title={`Edit ${server.name}`}>
          <Icon name="edit" className="h-3.5 w-3.5" /> Edit
        </Button>
        {confirmDelete ? (
          <>
            <Button size="sm" variant="danger" onClick={() => remove.mutate()} disabled={remove.isPending}>
              Confirm delete
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setConfirmDelete(false)}>
              Keep
            </Button>
          </>
        ) : (
          <Button size="sm" variant="ghost" onClick={() => setConfirmDelete(true)} title={`Delete ${server.name}`}>
            <Icon name="trash" className="h-3.5 w-3.5" /> Delete
          </Button>
        )}
      </div>
      {shownError && (
        <div className="mt-1.5 flex items-start gap-2 pl-[17px] font-mono text-[11px] leading-snug text-fault">
          <Icon name="alert" className="mt-px h-3.5 w-3.5 shrink-0" />
          <span className="whitespace-pre-wrap break-words">{shownError}</span>
        </div>
      )}
      {showTools && server.tools && server.tools.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-1.5 pl-[17px]">
          {server.tools.map((t) => (
            <Badge key={t.name} title={t.description}>
              {t.name}
            </Badge>
          ))}
        </div>
      )}
    </div>
  )
}

function ApprovalControl() {
  const qc = useQueryClient()
  const settings = useQuery({ queryKey: ['settings'], queryFn: () => api.get<Settings>('/api/settings') })
  const update = useMutation({
    mutationFn: (tool_approval: ToolApprovalMode) => api.put<Settings>('/api/settings', { tool_approval }),
    onSuccess: (data) => qc.setQueryData(['settings'], data)
  })
  const current = settings.data?.tool_approval ?? 'ask'
  return (
    <div className="space-y-1.5">
      <div className="flex items-center gap-3">
        <span className="font-mono text-[11px] tracking-[0.06em] text-mute">Ask before tools run</span>
        <div className="flex overflow-hidden rounded-lg border border-line2" role="radiogroup" aria-label="Tool approval">
          {APPROVAL_MODES.map((m) => (
            <button
              key={m.mode}
              type="button"
              role="radio"
              aria-checked={current === m.mode}
              title={m.hint}
              disabled={!settings.data || update.isPending}
              onClick={() => update.mutate(m.mode)}
              className={`px-3 py-1 font-mono text-[11px] tracking-[0.04em] transition-colors ${
                current === m.mode ? 'bg-signal/15 text-signal' : 'text-mute hover:text-fg'
              }`}
            >
              {m.label}
            </button>
          ))}
        </div>
      </div>
      <div className="font-mono text-[11px] tracking-[0.02em] text-mute">
        {APPROVAL_MODES.find((m) => m.mode === current)?.hint} Auto-approved servers and "always allowed" workspaces never ask.
      </div>
      {update.isError && <ErrorText>{errorMessage(update.error)}</ErrorText>}
    </div>
  )
}

/** Settings tile for user MCP servers (stdio and Streamable HTTP) and the tool-approval policy. */
export function McpSection() {
  const servers = useMcpServers()
  const [mode, setMode] = useState<{ kind: 'add' } | { kind: 'edit'; id: string } | { kind: 'import' } | null>(null)
  const list = servers.data ?? []
  const connected = list.filter((s) => s.status === 'connected').length
  const editing = mode?.kind === 'edit' ? (list.find((s) => s.id === mode.id) ?? null) : null

  return (
    <Tile className="col-span-2 px-[18px] py-4">
      <TileLabel
        icon={<ToolGlyph name="plug" className="h-3.5 w-3.5" />}
        right={
          servers.data && (
            <span className={`flex items-center gap-1.5 ${connected ? 'text-live' : 'text-mute'}`}>
              <Led color={connected ? 'live' : 'off'} />
              {connected}/{list.length} CONNECTED
            </span>
          )
        }
      >
        Tools · MCP
      </TileLabel>
      <h2 className="mt-2.5 text-[18px] font-semibold tracking-[-0.02em]">MCP servers</h2>
      <p className="mt-1 max-w-[620px] text-[12.5px] leading-relaxed text-mute">
        Give tool-capable models the tools of Model Context Protocol servers: local commands (npx, uvx, docker…) or Streamable HTTP
        endpoints. Turn them on per chat from the MCP menu in the composer.
      </p>
      <div className="mt-4 space-y-4">
        <ApprovalControl />
        <div className="border-t border-dashed border-[#22251f]" />
        {servers.isPending && <Spinner />}
        {servers.isError && <ErrorText>{errorMessage(servers.error)}</ErrorText>}
        {servers.data && list.length === 0 && !mode && (
          <div className="font-mono text-[11.5px] tracking-[0.02em] text-mute">No MCP servers yet.</div>
        )}
        {list.length > 0 && (
          <div>
            {list.map((s) =>
              editing?.id === s.id ? (
                <div key={s.id} className="py-2.5">
                  <ServerForm initial={s} onDone={() => setMode(null)} />
                </div>
              ) : (
                <ServerRow key={s.id} server={s} onEdit={() => setMode({ kind: 'edit', id: s.id })} />
              )
            )}
          </div>
        )}
        {mode?.kind === 'add' && <ServerForm initial={null} onDone={() => setMode(null)} />}
        {mode?.kind === 'import' && <ImportForm onDone={() => setMode(null)} />}
        {(!mode || mode.kind === 'edit') && (
          <div className="flex gap-2">
            <Button variant="accent" size="sm" onClick={() => setMode({ kind: 'add' })}>
              <Icon name="plus" className="h-3.5 w-3.5" /> Add server
            </Button>
            <Button size="sm" onClick={() => setMode({ kind: 'import' })}>
              Import JSON
            </Button>
          </div>
        )}
      </div>
    </Tile>
  )
}
