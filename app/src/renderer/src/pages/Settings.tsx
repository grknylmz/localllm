import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useSearchParams } from 'react-router-dom'
import { api, errorCode, errorMessage } from '../api'
import { Icon } from '../components/Icon'
import { PageHeader } from '../components/Page'
import { ToolGlyph, useRlyStatus } from '../components/ToolTrace'
import { McpSection } from '../components/settings/McpSection'
import { MlxSection } from '../components/settings/MlxSection'
import { RuntimeSection } from '../components/settings/RuntimeSection'
import { ShellSection } from '../components/settings/ShellSection'
import { Badge, Button, ErrorText, Led, SegBar, Slider, Spinner, Tile, TileLabel, inputClass } from '../components/ui'
import { useHarnesses } from '../lib/agents'
import { formatBytes, formatDuration } from '../lib/format'
import { useCopy, useHfToken, useNow, useSystem } from '../lib/hooks'
import type { HfTokenStatus, RlyStatus, Settings, SystemInfo } from '../types'

const RLY_EXTENSION_URL = 'https://chromewebstore.google.com/detail/apdjkpnoggmoijldlcgdjpngngkmimli'

/** Settings tile: uppercase caption, a mixed-case title (kept as-is for e2e text matching), then the body. */
function Section({
  caption,
  icon,
  title,
  description,
  right,
  className = '',
  children
}: {
  caption: string
  icon: ReactNode
  title: string
  description?: string
  right?: ReactNode
  className?: string
  children: ReactNode
}) {
  return (
    <Tile className={`px-[18px] py-4 ${className}`}>
      <TileLabel icon={icon} right={right}>
        {caption}
      </TileLabel>
      <h2 className="mt-2.5 text-[18px] font-semibold tracking-[-0.02em]">{title}</h2>
      {description && <p className="mt-1 max-w-[520px] text-[12.5px] leading-relaxed text-mute">{description}</p>}
      <div className="mt-4">{children}</div>
    </Tile>
  )
}

function Kv({ k, children }: { k: string; children: ReactNode }) {
  return (
    <div className="flex items-center gap-4 border-t border-dashed border-[#22251f] py-2.5 font-mono text-[11.5px] first:border-t-0">
      <span className="tracking-[0.1em] text-mute">{k}</span>
      <span className="ml-auto truncate text-right tabular-nums text-fg">{children}</span>
    </div>
  )
}

export default function SettingsPage() {
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 px-3.5 pb-3.5 pt-2">
      <PageHeader title="Settings" subtitle="daemon · 127.0.0.1" />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="grid grid-cols-2 items-start gap-3">
          <HfTokenSection />
          <OpenAiServerSection />
          <BrowserSection />
          <McpSection />
          <ShellSection />
          <RuntimeSection />
          <MlxSection />
          <SystemSection />
        </div>
      </div>
    </div>
  )
}

function HfTokenSection() {
  const qc = useQueryClient()
  const [params] = useSearchParams()
  const focus = params.get('focus') === 'hf-token'
  const inputRef = useRef<HTMLInputElement>(null)
  const status = useHfToken()
  const [token, setToken] = useState('')
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (focus) inputRef.current?.focus()
  }, [focus])

  const save = useMutation({
    mutationFn: () => api.put<HfTokenStatus>('/api/secrets/hf-token', { token: token.trim() }),
    onMutate: () => setError(null),
    onSuccess: (data) => {
      qc.setQueryData(['hf-token'], data)
      setToken('')
      void qc.invalidateQueries({ queryKey: ['catalog-detail'] })
    },
    onError: (err) => setError(errorCode(err) === 'invalid_token' ? 'Invalid token.' : errorMessage(err))
  })

  const clear = useMutation({
    mutationFn: () => api.del<HfTokenStatus>('/api/secrets/hf-token'),
    onSuccess: (data) => qc.setQueryData(['hf-token'], data),
    onError: (err) => setError(errorMessage(err))
  })

  const set = status.data?.set ?? false

  return (
    <Section
      caption="Credentials"
      icon={<Icon name="lock" className="h-3.5 w-3.5" />}
      title="Hugging Face token"
      description="Needed for gated repositories. Stored in the macOS Keychain and never shown again."
      right={
        !status.isPending && (
          <span className={`flex items-center gap-1.5 ${set ? 'text-live' : 'text-mute'}`}>
            <Led color={set ? 'live' : 'off'} />
            {set ? 'LINKED' : 'UNSET'}
          </span>
        )
      }
    >
      {focus && !set && (
        <div className="mb-3 flex items-start gap-2 rounded-lg border border-warn/30 bg-warn/5 px-3 py-2 text-[12.5px] text-warn">
          <Icon name="alert" className="mt-px h-4 w-4" />
          <span>This model is gated. Accept its license on huggingface.co, then paste a token with read access below.</span>
        </div>
      )}
      {status.isPending ? (
        <Spinner />
      ) : set ? (
        <div className="mb-3 flex items-center gap-3 text-[13px]">
          <Badge color="live">Connected</Badge>
          <span className="min-w-0 truncate text-mute">
            Signed in as <span className="font-mono text-fg">{status.data?.user ?? 'unknown'}</span>
          </span>
          <Button size="sm" variant="ghost" className="ml-auto" onClick={() => clear.mutate()} disabled={clear.isPending}>
            <Icon name="trash" className="h-3.5 w-3.5" />
            Remove token
          </Button>
        </div>
      ) : (
        <div className="mb-3 text-[13px] text-mute">No token set.</div>
      )}
      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault()
          if (token.trim()) save.mutate()
        }}
      >
        <input
          ref={inputRef}
          type="password"
          className={inputClass('min-w-0 flex-1 font-mono')}
          placeholder={set ? 'Replace token (hf_…)' : 'hf_…'}
          value={token}
          onChange={(e) => setToken(e.target.value)}
          autoComplete="off"
        />
        <Button type="submit" variant="primary" disabled={!token.trim() || save.isPending}>
          {save.isPending ? <Spinner className="h-3 w-3" /> : 'Save'}
        </Button>
      </form>
      {error && (
        <div className="mt-3">
          <ErrorText>{error}</ErrorText>
        </div>
      )}
    </Section>
  )
}

function OpenAiServerSection() {
  const qc = useQueryClient()
  const settings = useQuery({ queryKey: ['settings'], queryFn: () => api.get<Settings>('/api/settings') })
  const [port, setPort] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [copied, copy] = useCopy()
  const agents = (useHarnesses().data ?? []).filter((h) => h.connected)

  useEffect(() => {
    if (settings.data) setPort(String(settings.data.openai_server_port))
  }, [settings.data?.openai_server_port])

  const update = useMutation({
    mutationFn: (body: Partial<Pick<Settings, 'openai_server_enabled' | 'openai_server_port'>>) =>
      api.put<Settings>('/api/settings', body),
    onMutate: () => setError(null),
    onSuccess: (data) => qc.setQueryData(['settings'], data),
    onError: (err) => {
      setError(
        errorCode(err) === 'port_in_use'
          ? `Port ${port} is already in use by another app. Choose a different port.`
          : errorMessage(err)
      )
      void qc.invalidateQueries({ queryKey: ['settings'] })
    }
  })

  const s = settings.data
  const portNum = Number(port)
  const portValid = Number.isInteger(portNum) && portNum >= 1024 && portNum <= 65535
  const baseUrl = `http://127.0.0.1:${s?.openai_server_port ?? 11435}/v1`
  const on = s?.openai_server_enabled ?? false

  return (
    <Section
      caption="Endpoint"
      icon={<Icon name="terminal" className="h-3.5 w-3.5" />}
      title="OpenAI-compatible server"
      description="Lets other apps on this Mac use your local models through the OpenAI API. No authentication; bound to 127.0.0.1 only."
      right={
        s && (
          <span className={`flex items-center gap-1.5 ${on && s.openai_server_running ? 'text-live' : on ? 'text-fault' : 'text-mute'}`}>
            <Led color={on && s.openai_server_running ? 'live' : on ? 'fault' : 'off'} pulse={on && s.openai_server_running} />
            {on ? (s.openai_server_running ? 'UP' : 'DOWN') : 'OFF'}
          </span>
        )
      }
    >
      {settings.isPending && <Spinner />}
      {settings.isError && <ErrorText>{errorMessage(settings.error)}</ErrorText>}
      {s && (
        <div className="space-y-4">
          <label className="flex items-center gap-3 text-[13px]">
            <button
              type="button"
              role="switch"
              aria-checked={s.openai_server_enabled}
              disabled={update.isPending}
              onClick={() => update.mutate({ openai_server_enabled: !s.openai_server_enabled })}
              className={`relative h-5 w-9 shrink-0 rounded-full border transition-colors disabled:opacity-60 ${
                on ? 'border-live bg-live' : 'border-line2 bg-tile2'
              }`}
            >
              <span
                className={`absolute top-[2px] h-3.5 w-3.5 rounded-full transition-all ${
                  on ? 'left-[18px] bg-[#090a09]' : 'left-[2px] bg-mute'
                }`}
              />
            </button>
            Enable server
            {on &&
              (s.openai_server_running ? <Badge color="live">Running</Badge> : <Badge color="red">Not running</Badge>)}
          </label>
          {agents.length > 0 && (
            <div className="text-[12px] text-mute">
              Used by connected agents: {agents.map((h) => h.name).join(', ')}. Turning the server off breaks them.
            </div>
          )}
          <div className="border-t border-dashed border-[#22251f]" />
          <form
            className="flex items-center gap-2 text-[13px]"
            onSubmit={(e) => {
              e.preventDefault()
              if (portValid) update.mutate({ openai_server_port: portNum })
            }}
          >
            <span className="w-12 font-mono text-[11.5px] tracking-[0.06em] text-mute">Port</span>
            <input
              className={inputClass('w-28 font-mono tabular-nums')}
              value={port}
              onChange={(e) => setPort(e.target.value.replace(/\D/g, ''))}
            />
            <Button
              type="submit"
              size="sm"
              disabled={!portValid || portNum === s.openai_server_port || update.isPending}
            >
              Save port
            </Button>
          </form>
          <div className="flex items-center gap-2 text-[13px]">
            <span className="w-12 font-mono text-[11.5px] tracking-[0.06em] text-mute">URL</span>
            <code className="min-w-0 truncate rounded-lg border border-line2 bg-[#0b0c0b] px-2.5 py-1 font-mono text-[12.5px] text-fg">
              {baseUrl}
            </code>
            <Button size="sm" variant="ghost" onClick={() => copy(baseUrl)}>
              <Icon name={copied ? 'check' : 'copy'} className="h-3.5 w-3.5" />
              {copied ? 'Copied' : 'Copy'}
            </Button>
          </div>
          {error && <ErrorText>{error}</ErrorText>}
        </div>
      )}
    </Section>
  )
}

/** rly session link: lets tool-capable models drive the user's Chrome (`browser` chat param). */
function BrowserSection() {
  const qc = useQueryClient()
  const rly = useRlyStatus()
  const [link, setLink] = useState('')
  const [error, setError] = useState<string | null>(null)

  const connect = useMutation({
    mutationFn: () => api.put<RlyStatus>('/api/integrations/rly', { link: link.trim() }),
    onMutate: () => setError(null),
    onSuccess: (data) => {
      qc.setQueryData(['rly'], data)
      setLink('')
    },
    onError: (err) => setError(errorMessage(err))
  })

  const disconnect = useMutation({
    mutationFn: () => api.del<RlyStatus>('/api/integrations/rly'),
    onMutate: () => setError(null),
    onSuccess: (data) => qc.setQueryData(['rly'], data),
    onError: (err) => setError(errorMessage(err))
  })

  const s = rly.data
  const connected = s?.connected ?? false
  const stale = !!s && !connected && !!s.session

  return (
    <Section
      caption="Browser · rly"
      icon={<ToolGlyph name="browser" className="h-3.5 w-3.5" />}
      title="Browser"
      description="Let local models drive your Chrome through the rly extension: signed-in sites, intranet, SaaS. Nothing is stored except the session link."
      right={
        s && (
          <span className={`flex items-center gap-1.5 ${connected ? 'text-live' : stale ? 'text-warn' : 'text-mute'}`}>
            <Led color={connected ? 'live' : 'off'} pulse={connected} />
            {connected ? 'LINKED' : stale ? 'STALE' : 'OFF'}
          </span>
        )
      }
    >
      {rly.isPending && <Spinner />}
      {rly.isError && <ErrorText>{errorMessage(rly.error)}</ErrorText>}
      {s && (
        <div className="space-y-3">
          {s.session && (
            <div className="flex items-center gap-3 text-[13px]">
              <Badge color={connected ? 'live' : 'amber'}>{connected ? 'Connected' : 'Unreachable'}</Badge>
              <span className="min-w-0 truncate font-mono text-[12px] text-fg" title={s.session}>
                {s.session}
              </span>
              <Button
                size="sm"
                variant="ghost"
                className="ml-auto"
                onClick={() => disconnect.mutate()}
                disabled={disconnect.isPending}
              >
                Disconnect
              </Button>
            </div>
          )}
          {connected && s.tools.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="mr-1 font-mono text-[10px] tracking-[0.1em] text-mute">TOOLS</span>
              {s.tools.map((t) => (
                <Badge key={t}>{t}</Badge>
              ))}
            </div>
          )}
          {connected && (
            <div className="font-mono text-[11px] tracking-[0.02em] text-mute">
              Session ends when you press End session in the extension
            </div>
          )}
          {!connected && s.error && (
            <div className="flex items-start gap-2 rounded-lg border border-warn/30 bg-warn/5 px-3 py-2 font-mono text-[11.5px] leading-snug text-warn">
              <Icon name="alert" className="mt-px h-3.5 w-3.5" />
              <span>{s.error}</span>
            </div>
          )}
          {!connected && (
            <form
              className="flex gap-2"
              onSubmit={(e) => {
                e.preventDefault()
                if (link.trim()) connect.mutate()
              }}
            >
              <input
                className={inputClass('min-w-0 flex-1 font-mono')}
                placeholder="Paste the rly session link (https://…/api/rly_…)"
                value={link}
                onChange={(e) => setLink(e.target.value)}
                autoComplete="off"
                spellCheck={false}
              />
              <Button type="submit" variant="primary" disabled={!link.trim() || connect.isPending}>
                Connect browser
              </Button>
            </form>
          )}
          {error && <ErrorText>{error}</ErrorText>}
          <a
            href={RLY_EXTENSION_URL}
            target="_blank"
            rel="noreferrer"
            className="inline-block font-mono text-[11px] tracking-[0.02em] text-live underline decoration-live/40 underline-offset-2 hover:decoration-live"
          >
            Get the rly extension
          </a>
        </div>
      )}
    </Section>
  )
}

function SystemSection() {
  const sys = useSystem()
  const now = useNow(1000)
  const d = sys.data
  // Advance the fetched uptime locally so the readout ticks between refetches.
  const uptime = d ? d.uptime_secs + Math.max(0, (now.getTime() - sys.dataUpdatedAt) / 1000) : 0
  const budgetShare = d && d.total_ram_bytes > 0 ? d.gpu_budget_bytes / d.total_ram_bytes : 0

  return (
    <Section caption="Host" icon={<Icon name="cpu" className="h-3.5 w-3.5" />} title="System" className="col-span-2">
      {sys.isPending && <Spinner />}
      {sys.isError && <ErrorText>{errorMessage(sys.error)}</ErrorText>}
      {d && (
        <div className="grid grid-cols-2 gap-x-10">
          <div>
            <Kv k="CHIP">{d.chip}</Kv>
            <Kv k="MEMORY">{formatBytes(d.total_ram_bytes)}</Kv>
            <Kv k="GPU BUDGET">
              {formatBytes(d.gpu_budget_bytes)}
              <span className="ml-2 text-mute">
                {Math.round(budgetShare * 100)}% · {BUDGET_SOURCE[d.gpu_budget_source]}
              </span>
            </Kv>
            <Kv k="WIRED LIMIT">
              {d.gpu_wired_limit_mb > 0 ? `${(d.gpu_wired_limit_mb / 1024).toFixed(0)} GB (raised)` : 'macOS default'}
            </Kv>
          </div>
          <div>
            <Kv k="DISK FREE">{formatBytes(d.free_disk_bytes)}</Kv>
            <Kv k="UPTIME">{formatDuration(uptime)}</Kv>
            <div className="py-2.5">
              <div className="mb-1.5 flex font-mono text-[10px] tracking-[0.1em] text-mute">
                <span>GPU BUDGET / RAM</span>
              </div>
              <SegBar value={budgetShare} segments={32} className="h-2.5" />
            </div>
          </div>
        </div>
      )}
      {d && <GpuLimitControl info={d} />}
    </Section>
  )
}

const BUDGET_SOURCE: Record<SystemInfo['gpu_budget_source'], string> = {
  metal: 'Metal limit',
  sysctl: 'sysctl',
  estimate: 'estimated'
}

const GIB = 1024 ** 3

/**
 * Raises or restores `iogpu.wired_limit_mb`, the cap on unified memory the GPU may wire. The daemon
 * runs sysctl through macOS's administrator prompt; macOS resets the value at restart.
 */
function GpuLimitControl({ info }: { info: SystemInfo }) {
  const qc = useQueryClient()
  const ramGb = Math.round(info.total_ram_bytes / GIB)
  const maxGb = Math.floor(info.gpu_max_limit_mb / 1024)
  const currentGb = Math.round(info.gpu_budget_bytes / GIB)
  const [target, setTarget] = useState(currentGb)
  useEffect(() => setTarget(currentGb), [currentGb])

  const apply = useMutation({
    mutationFn: (limit_mb: number) => api.put<SystemInfo>('/api/system/gpu-limit', { limit_mb }),
    onSuccess: (next) => {
      qc.setQueryData(['system'], next)
      // Fit badges, recommendations and memory maps all depend on the budget.
      void qc.invalidateQueries()
    }
  })

  const lost = info.gpu_saved_limit_mb != null && info.gpu_wired_limit_mb === 0
  const reserveGb = ramGb - target
  return (
    <div className="mt-4 border-t border-line pt-4">
      <div className="flex items-baseline gap-3">
        <div className="text-[14px] font-semibold">GPU memory limit</div>
        <span className="hud-label">Push models to the limit</span>
      </div>
      <p className="mt-1 max-w-[760px] text-[12.5px] leading-relaxed text-mute">
        macOS lets the GPU wire only part of unified memory ({formatBytes(info.gpu_budget_bytes)} now). Raising it lets
        bigger models and longer contexts load. Applying asks for your administrator password; macOS resets the limit at
        restart. Keep at least 8 GB for macOS and your apps, and reload loaded models to use the new limit.
      </p>
      {lost && (
        <div className="mt-3 flex items-center gap-3 rounded-lg border border-warn/30 bg-warn/5 px-3 py-2 text-[12.5px] text-warn">
          <Icon name="alert" className="h-3.5 w-3.5" />
          macOS reset the {(info.gpu_saved_limit_mb! / 1024).toFixed(0)} GB limit you set at the last restart.
          <Button size="sm" variant="accent" className="ml-auto" disabled={apply.isPending} onClick={() => apply.mutate(info.gpu_saved_limit_mb!)}>
            Re-apply
          </Button>
        </div>
      )}
      <div className="mt-3 grid grid-cols-[1fr_auto] items-end gap-6">
        <div>
          <Slider
            label="New limit"
            value={target}
            min={8}
            max={maxGb}
            step={1}
            onChange={setTarget}
            format={(v) => `${v} GB of ${ramGb} GB · ${ramGb - v} GB left for macOS`}
          />
          <div className="mt-2 flex gap-2 font-mono text-[10.5px]">
            {[
              ['RAM − 16 GB', ramGb - 16],
              ['RAM − 8 GB', ramGb - 8],
              ['Max (RAM − 4 GB)', maxGb]
            ]
              .filter(([, v]) => (v as number) >= 8)
              .map(([label, v]) => (
                <button
                  key={label}
                  type="button"
                  onClick={() => setTarget(v as number)}
                  className={`rounded-md border px-2 py-0.5 ${target === v ? 'border-signal/60 text-signal' : 'border-line2 text-mute hover:text-fg'}`}
                >
                  {label}
                </button>
              ))}
          </div>
        </div>
        <div className="flex gap-2">
          <Button variant="primary" disabled={apply.isPending || target === currentGb} onClick={() => apply.mutate(target * 1024)}>
            {apply.isPending ? <Spinner className="h-3 w-3" /> : 'Apply limit'}
          </Button>
          <Button disabled={apply.isPending || info.gpu_wired_limit_mb === 0} onClick={() => apply.mutate(0)}>
            Restore default
          </Button>
        </div>
      </div>
      {reserveGb < 8 && (
        <div className="mt-2 font-mono text-[11px] text-warn">
          Only {reserveGb} GB left for macOS: the system may swap or stall under load.
        </div>
      )}
      {apply.isError && (
        <div className="mt-3">
          <ErrorText>{errorCode(apply.error) === 'cancelled' ? 'Cancelled: the limit is unchanged.' : errorMessage(apply.error)}</ErrorText>
        </div>
      )}
    </div>
  )
}
