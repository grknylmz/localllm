import { useMutation, useQueryClient } from '@tanstack/react-query'
import { api, errorCode, errorMessage } from '../../api'
import { useAgentView, useHarnesses, useInstallHarness } from '../../lib/agents'
import { useCopy } from '../../lib/hooks'
import type { Harness } from '../../types'
import { Icon } from '../Icon'
import { Button, ErrorText, Led, Modal, Switch } from '../ui'

/** Harness install state, LocalLLM connection toggles and config paths. */
export function HarnessesPanel({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient()
  const harnesses = useHarnesses()
  const rescan = useMutation({
    mutationFn: () => api.post<Harness[]>('/api/agents/harnesses/rescan'),
    onSuccess: (data) => qc.setQueryData(['agent-harnesses'], data)
  })
  return (
    <Modal title="Harnesses" onClose={onClose} width="max-w-2xl">
      <div className="flex justify-end">
        <Button size="sm" variant="ghost" disabled={rescan.isPending} onClick={() => rescan.mutate()}>
          <Icon name="refresh" className="h-3 w-3" />
          Rescan
        </Button>
      </div>
      {harnesses.isError && <ErrorText>{errorMessage(harnesses.error)}</ErrorText>}
      <div className="mt-1">
        {(harnesses.data ?? []).map((h) => (
          <HarnessRow key={h.id} harness={h} onInstalling={onClose} />
        ))}
      </div>
    </Modal>
  )
}

function HarnessRow({ harness: h, onInstalling }: { harness: Harness; onInstalling: () => void }) {
  const qc = useQueryClient()
  const [copied, copy] = useCopy()
  const show = useAgentView((s) => s.show)
  const toggle = useMutation({
    mutationFn: (on: boolean) => api.post<Harness>(`/api/agents/harnesses/${h.id}/${on ? 'connect' : 'disconnect'}`),
    onSettled: () => qc.invalidateQueries({ queryKey: ['agent-harnesses'] })
  })
  const install = useInstallHarness()
  return (
    <div className="border-t border-dashed border-[#22251f] py-2 first:border-t-0">
      <div className="flex items-center gap-2.5">
        <Led color={h.installed ? 'live' : 'off'} />
        <div className="min-w-0 flex-1">
          <div className="text-[13.5px]">{h.name}</div>
          <div className="truncate font-mono text-[10.5px] text-mute" title={h.path ?? h.install_command}>
            {h.path ?? 'Not installed'}
          </div>
        </div>
        {!h.installed && (
          <Button
            size="sm"
            variant="ghost"
            disabled={install.isPending}
            onClick={() =>
              install.mutate(h.id, {
                onSuccess: (s) => {
                  show(s.id)
                  onInstalling()
                }
              })
            }
          >
            Install
          </Button>
        )}
        <Switch on={h.connected} disabled={toggle.isPending} label={`Connect ${h.name} to LocalLLM`} onChange={(on) => toggle.mutate(on)} />
      </div>
      <div className="mt-1 flex items-center gap-1.5 pl-[17px] font-mono text-[10.5px] text-mute">
        <span className="min-w-0 truncate" title={h.config_path}>
          {h.config_path}
        </span>
        <button className="shrink-0 hover:text-fg" title="Reveal in Finder" onClick={() => void window.localllm.revealPath(h.config_path)}>
          <Icon name="folder" className="h-3 w-3" />
        </button>
      </div>
      {/* A failed config edit lives on the harness row (`config_error`), which clears once a later write succeeds. */}
      {(h.config_error || (toggle.isError && errorCode(toggle.error) !== 'config_edit_failed') || install.isError) && (
        <div className="mt-1.5 pl-[17px]">
          <ErrorText>
            {h.config_error ?? errorMessage(toggle.error ?? install.error)}
            {h.snippet && (
              <Button size="sm" variant="ghost" className="ml-2" onClick={() => copy(h.snippet!)}>
                {copied ? 'Copied' : 'Copy snippet'}
              </Button>
            )}
          </ErrorText>
        </div>
      )}
    </div>
  )
}
