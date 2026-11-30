import { useEffect, useState } from 'react'
import { Link, Navigate, NavLink, Route, Routes, useLocation } from 'react-router-dom'
import { CommandPalette } from './components/CommandPalette'
import { Icon, type IconName } from './components/Icon'
import { PreflightModal } from './components/PreflightModal'
import { useAgentSessions } from './lib/agents'
import { formatBytes } from './lib/format'
import { useDownloadRate, useGpuUsage, useNow, useSystem } from './lib/hooks'
import { LOW_DISK_BYTES, pressureLabel, useLatestSample, useSystemWarning } from './lib/system'
import AgentsPage from './pages/Agents'
import ChatPage from './pages/Chat'
import ComparePage from './pages/Compare'
import DiscoverPage from './pages/Discover'
import HomePage from './pages/Home'
import KnowledgePage from './pages/Knowledge'
import LibraryPage from './pages/Library'
import LogsPage from './pages/Logs'
import SettingsPage from './pages/Settings'
import SystemPage from './pages/System'
import QuickAskPage, { useShellNavigation } from './pages/QuickAsk'
import { useEvents } from './store/events'

const NAV: { to: string; label: string; icon: IconName }[] = [
  { to: '/home', label: 'Home', icon: 'home' },
  { to: '/discover', label: 'Discover', icon: 'search' },
  { to: '/library', label: 'Library', icon: 'library' },
  { to: '/chat', label: 'Chat', icon: 'chat' },
  { to: '/agents', label: 'Agents', icon: 'terminal' },
  { to: '/compare', label: 'Compare', icon: 'compare' },
  { to: '/knowledge', label: 'Knowledge', icon: 'book' },
  { to: '/system', label: 'System', icon: 'cpu' }
]

function Segments({ fraction }: { fraction: number }) {
  const on = Math.round(Math.min(1, Math.max(0, fraction)) * 12)
  return (
    <span className="inline-flex gap-[2px]">
      {Array.from({ length: 12 }, (_, i) => (
        <i key={i} className={`h-2.5 w-[5px] ${i < on ? (fraction > 0.9 ? 'bg-fault' : 'bg-signal') : 'bg-dim'}`} />
      ))}
    </span>
  )
}

const gib = (n: number) => (n / 1024 ** 3).toFixed(1)

function StatusBar() {
  const connected = useEvents((s) => s.connected)
  const system = useSystem()
  const { used, budget, loaded } = useGpuUsage()
  const latest = useLatestSample()
  const rate = useDownloadRate()
  const now = useNow()
  const cell = 'flex h-full shrink-0 items-center gap-2 whitespace-nowrap border-r border-line px-3'
  const link = `${cell} no-drag hover:text-fg`
  const pressure = pressureLabel(latest?.pressure)
  const hot = latest?.thermal === 'serious' || latest?.thermal === 'critical'
  return (
    <div className="drag flex h-[34px] shrink-0 items-center overflow-hidden border-b border-line pl-[84px] font-mono text-[10.5px] tracking-[0.08em] text-mute">
      <span className={cell}>
        <b className="font-medium text-fg">LOCALLLM</b>
      </span>
      <span className={cell}>
        {/* "Apple M5 Max" → "M5 MAX" */}
        {(system.data?.chip ?? '').replace(/^Apple\s+/i, '').toUpperCase() || '—'} ·{' '}
        <b className="font-normal text-fg">{system.data ? formatBytes(system.data.total_ram_bytes).replace(' ', '') : '—'}</b>
      </span>
      <Link to="/system?tab=cpu" className={link} title="CPU use across all cores">
        CPU <Segments fraction={(latest?.cpu_pct ?? 0) / 100} />
        <b className="font-normal text-fg">{latest ? `${latest.cpu_pct.toFixed(0)}%` : '—'}</b>
      </Link>
      <Link
        to="/system?tab=gpu"
        className={link}
        title="GPU utilization · memory reserved by loaded models (weights + estimated KV cache) / GPU budget"
      >
        GPU <Segments fraction={(latest?.gpu_pct ?? 0) / 100} />
        <b className="font-normal text-fg">
          {latest?.gpu_pct != null ? `${latest.gpu_pct.toFixed(0)}%` : '—'} · {gib(used)}/{gib(budget)}G
        </b>
      </Link>
      <Link to="/system?tab=memory" className={link} title={`Memory used / total · pressure ${pressure.label}`}>
        MEM{' '}
        <b className={`font-normal ${latest ? pressure.className : 'text-fg'}`}>
          {latest ? `${gib(latest.mem_used_bytes)}/${gib(latest.mem_total_bytes)}G` : '—'}
        </b>
        {latest && latest.swap_used_bytes > 0 && <span>· SWAP {gib(latest.swap_used_bytes)}G</span>}
      </Link>
      <Link to="/system?tab=disk" className={link} title="Free space on the disk holding LocalLLM data">
        DISK{' '}
        <b className={`font-normal ${latest && latest.disk_free_bytes < LOW_DISK_BYTES ? 'text-warn' : 'text-fg'}`}>
          {latest ? `${formatBytes(latest.disk_free_bytes).replace(' ', '')} FREE` : '—'}
        </b>
      </Link>
      {hot && (
        <Link to="/system" className={link} title="macOS is throttling to cool down">
          THERMAL <b className={`font-normal ${latest?.thermal === 'critical' ? 'text-fault' : 'text-warn'}`}>{latest?.thermal.toUpperCase()}</b>
        </Link>
      )}
      <span className={cell}>
        HOT <b className="font-normal text-fg">{loaded.length}</b>
      </span>
      <span className={cell}>
        NET <b className="font-normal text-fg">{rate > 0 ? `↓${formatBytes(rate).replace(' ', '')}/S` : 'IDLE'}</b>
      </span>
      <span className={`${cell} ml-auto border-l`}>
        <i className={`inline-block h-[7px] w-[7px] rounded-full ${connected ? 'bg-live shadow-glow-live' : 'animate-pulse bg-warn'}`} />
        <span className={connected ? 'text-live' : 'text-warn'}>{connected ? 'Daemon connected' : 'Connecting…'}</span>
      </span>
      <span className="flex h-full items-center px-3.5 text-fg">{now.toLocaleTimeString([], { hour12: false })}</span>
    </div>
  )
}

function DownloadsDot() {
  const active = useEvents((s) => Object.values(s.progress).some((p) => p.bytes_per_sec > 0))
  if (!active) return null
  return <span className="absolute right-1 top-1 h-[7px] w-[7px] rounded-full bg-signal shadow-glow-signal" />
}

function SystemDot() {
  if (!useSystemWarning()) return null
  return <span className="absolute right-1 top-1 h-[7px] w-[7px] rounded-full bg-warn" />
}

function AgentsDot() {
  const waiting = (useAgentSessions().data ?? []).some((s) => s.activity === 'attention')
  if (!waiting) return null
  return <span className="absolute right-1 top-1 h-[7px] w-[7px] rounded-full bg-warn" />
}

/** Dock badge: agent sessions waiting on the user. */
function AgentBadge() {
  const count = (useAgentSessions().data ?? []).filter((s) => s.activity === 'attention').length
  useEffect(() => {
    void window.localllm.setBadge(count)
  }, [count])
  return null
}

function RailLink({ to, label, icon }: { to: string; label: string; icon: IconName }) {
  return (
    <NavLink
      to={to}
      className={({ isActive }) =>
        `relative flex h-[46px] w-[56px] flex-col items-center justify-center gap-[3px] rounded-[14px] font-mono text-[8.5px] transition-colors ${
          isActive ? 'bg-live text-[#090a09]' : 'text-mute hover:bg-tile2 hover:text-fg'
        }`
      }
    >
      <Icon name={icon} className="h-[17px] w-[17px]" />
      <span>{label}</span>
      {to === '/library' && <DownloadsDot />}
      {to === '/system' && <SystemDot />}
      {to === '/agents' && <AgentsDot />}
    </NavLink>
  )
}

function Rail() {
  return (
    <nav className="flex w-16 shrink-0 flex-col items-center gap-1.5 pb-3 pt-3">
      {NAV.map((n) => (
        <RailLink key={n.to} {...n} />
      ))}
      <div className="mt-auto">
        <RailLink to="/settings" label="Settings" icon="settings" />
      </div>
    </nav>
  )
}

export default function App() {
  const [palette, setPalette] = useState(false)

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setPalette((p) => !p)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
  useShellNavigation()
  const { pathname } = useLocation()

  // The Quick Ask panel window renders without the app chrome.
  if (pathname === '/quick') return <QuickAskPage />

  return (
    <div className="flex h-full flex-col">
      <StatusBar />
      <div className="flex min-h-0 flex-1">
        <Rail />
        <main className="relative flex min-w-0 flex-1 flex-col">
          <Routes>
            <Route path="/" element={<Navigate to="/home" replace />} />
            <Route path="/home" element={<HomePage onOpenPalette={() => setPalette(true)} />} />
            <Route path="/discover" element={<DiscoverPage />} />
            <Route path="/library" element={<LibraryPage />} />
            <Route path="/chat/:id?" element={<ChatPage />} />
            <Route path="/agents" element={<AgentsPage />} />
            <Route path="/compare" element={<ComparePage />} />
            <Route path="/knowledge" element={<KnowledgePage />} />
            <Route path="/settings" element={<SettingsPage />} />
            <Route path="/system" element={<SystemPage />} />
            <Route path="/logs" element={<LogsPage />} />
            <Route path="*" element={<Navigate to="/home" replace />} />
          </Routes>
        </main>
      </div>
      {palette && <CommandPalette onClose={() => setPalette(false)} />}
      <PreflightModal />
      <AgentBadge />
    </div>
  )
}
