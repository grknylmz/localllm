import { create } from 'zustand'
import { api } from '../api'
import type { Model, Preflight } from '../types'

interface PreflightState {
  /** Model waiting for the user's decision; the preflight modal is open while set. */
  model: Model | null
  result: Preflight | null
  error: string | null
}

export const usePreflight = create<PreflightState>(() => ({ model: null, result: null, error: null }))

/**
 * Loads a model by hand: checks free memory first and asks before a load that would leave little
 * headroom, push macOS into swap, or exceed the GPU budget. The check is advisory: when it fails
 * the load goes ahead (the daemon still enforces the GPU fit).
 */
export async function loadModel(model: Model): Promise<void> {
  let result: Preflight | null = null
  try {
    result = await api.get<Preflight>(`/api/models/${model.id}/preflight`)
  } catch {
    // fall through to the load
  }
  if (result && result.verdict !== 'ok') {
    usePreflight.setState({ model, result, error: null })
    return
  }
  await api.post(`/api/models/${model.id}/load`)
}
