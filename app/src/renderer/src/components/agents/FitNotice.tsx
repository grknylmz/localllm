import { useAgentFit } from '../../lib/agents'
import { Button } from '../ui'

/** Memory-guard warning for agents on `modelIds`; renders nothing when they fit. */
export function FitNotice({ modelIds, onUnify }: { modelIds: string[]; onUnify?: () => void }) {
  const fit = useAgentFit(modelIds)
  const v = fit.data
  if (!v || v.verdict === 'ok') return null
  return (
    <div className="flex items-start gap-2 text-[12px] leading-snug text-warn">
      <span className="min-w-0 flex-1">{v.message}</span>
      {onUnify && v.verdict === 'thrash' && (
        <Button size="sm" variant="ghost" onClick={onUnify}>
          Use one model for all lanes
        </Button>
      )}
    </div>
  )
}
