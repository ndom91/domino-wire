import { type MutationKey, useMutationState, useQueryClient } from '@tanstack/react-query'

// Preference saves share a scope, so they run one after another in the order they were made.
export const PREFERENCES_SCOPE = { id: 'preferences' }

/**
 * Picks that show at once while they save: the changes still on their way to the server (oldest
 * first), to lay over the saved data. A failed one drops out, which undoes its pick.
 * `readUnsaved` is the same list at the moment of a tap, as two quick taps may share one render.
 */
export function useUnsaved<T>(mutationKey: MutationKey) {
  const queryClient = useQueryClient()
  const filters = { mutationKey, status: 'pending' as const }
  const unsaved = useMutationState({ filters, select: (m) => m.state.variables as T })
  const readUnsaved = () =>
    queryClient
      .getMutationCache()
      .findAll(filters)
      .map((m) => m.state.variables as T)
  return { unsaved, readUnsaved }
}
