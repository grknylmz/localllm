import { useQuery } from '@tanstack/react-query'
import { api } from '../api'
import type { IconName } from '../components/Icon'
import type { CatalogFilters, CatalogItem, LeaderboardEntry, ModelFormat } from '../types'

export const ACTIVE_CHIP = 'border-signal/50 bg-signal/10 text-signal'
export const INACTIVE_CHIP = 'border-line2 text-[#b4b6af] hover:border-[#4a4e46] hover:text-fg'

/** Parameter slider stops in billions; the ends are open (`<1B`, `>500B`). */
export const PARAM_STOPS = [1, 3, 6, 9, 12, 24, 32, 64, 128, 256, 500]
export const PARAM_LAST = PARAM_STOPS.length - 1
export const PARAM_LABELS = PARAM_STOPS.map((b, i) =>
  i === 0 ? '<1B' : i === PARAM_LAST ? '>500B' : i % 2 === 0 ? `${b}B` : ''
)

/** Slider indices to `params_min`/`params_max`; the end stops leave that side open. */
export function paramQuery([lo, hi]: [number, number]): { params_min?: number; params_max?: number } {
  return {
    params_min: lo === 0 ? undefined : PARAM_STOPS[lo],
    params_max: hi === PARAM_LAST ? undefined : PARAM_STOPS[hi]
  }
}

/** Results across loaded pages without repeats: paging by offset on a moving sort can return a
 *  model twice. */
export function uniqueItems(pages: { items: CatalogItem[] }[] | undefined): CatalogItem[] {
  const seen = new Set<string>()
  const out: CatalogItem[] = []
  for (const page of pages ?? [])
    for (const item of page.items) {
      const key = `${item.source}:${item.format}:${item.id}`
      if (!seen.has(key)) {
        seen.add(key)
        out.push(item)
      }
    }
  return out
}

export const TASK_ICONS: Record<string, IconName> = {
  'text-generation': 'chat',
  'image-text-to-text': 'image',
  vision: 'image',
  'feature-extraction': 'library',
  'sentence-similarity': 'library',
  'sentence-embedding': 'library',
  embedding: 'library',
  tools: 'bolt',
  thinking: 'brain'
}

export function useCatalogFilters() {
  return useQuery({
    queryKey: ['catalog-filters'],
    queryFn: () => api.get<CatalogFilters>('/api/catalog/filters'),
    staleTime: 5 * 60_000
  })
}

export function useLeaderboard(bench: string, format: ModelFormat) {
  return useQuery({
    queryKey: ['catalog-leaderboard', bench, format],
    queryFn: () => api.get<LeaderboardEntry[]>(`/api/catalog/leaderboard?${new URLSearchParams({ bench, format })}`),
    enabled: !!bench,
    staleTime: 30 * 60_000
  })
}

/** Leaderboard entries by lowercased model id; build once per entries array (`useMemo`). */
export function scoreIndex(entries: LeaderboardEntry[] | undefined): Map<string, LeaderboardEntry> {
  return new Map((entries ?? []).map((e) => [e.model_id.toLowerCase(), e]))
}

/** The entry for a result or the repo it quantizes. */
export function scoreFor(index: Map<string, LeaderboardEntry>, item: CatalogItem): LeaderboardEntry | undefined {
  return index.get((item.base_model ?? item.id).toLowerCase())
}
