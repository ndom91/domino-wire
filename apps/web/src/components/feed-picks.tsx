import { savePreferencesMutation } from '@dn/queries'
import {
  DESK_LABELS,
  DESKS,
  type Desk,
  REGION_LABELS,
  REGIONS,
  type Region,
  TOPIC_DESK,
  TOPIC_LABELS,
  TOPICS,
  type Topic,
  type UserPreferences,
  type UserPreferencesUpdate,
} from '@dn/schemas'
import { cx, Notice } from '@dn/ui'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { api, queries } from '../lib/api.ts'
import { PREFERENCES_SCOPE, useUnsaved } from '../lib/queued-saves.ts'
import { LoadError } from './load-error.tsx'

const toggle = <T,>(list: readonly T[], item: T) =>
  list.includes(item) ? list.filter((x) => x !== item) : [...list, item]

export function Chips<T extends string>({
  label,
  options,
  selected,
  disabled,
  onToggle,
  labelOf,
}: {
  label: string
  options: readonly T[]
  labelOf: (value: T) => string
  selected: readonly T[]
  disabled: boolean
  onToggle: (value: T) => void
}) {
  return (
    <fieldset>
      <legend className="mb-2 type-label text-text-muted">{label}</legend>
      <div className="flex flex-wrap gap-2">
        {options.map((o) => {
          const on = selected.includes(o)
          return (
            <button
              key={o}
              type="button"
              aria-pressed={on}
              disabled={disabled}
              onClick={() => onToggle(o)}
              className={cx(
                'min-h-tap border px-3 text-sm font-semibold disabled:cursor-not-allowed disabled:opacity-40',
                on
                  ? 'border-text bg-text text-canvas'
                  : 'border-border-strong text-text-secondary hover:text-text',
              )}
            >
              {labelOf(o)}
            </button>
          )
        })}
      </div>
    </fieldset>
  )
}

type Section = 'regions' | 'desks' | 'topics'

const PICKS_KEY = ['me', 'preferences', 'picks'] as const

/** Regions, desks and topics that rank Stories up on For You. Each tap shows at once and saves. */
export function FeedPicks({
  sections,
}: {
  /** Which pickers to show; onboarding shows them a step at a time. */
  sections: readonly Section[]
}) {
  const queryClient = useQueryClient()
  const prefs = useQuery(queries.preferences())
  const [error, setError] = useState<string | null>(null)
  const save = useMutation({
    ...savePreferencesMutation(api, queryClient),
    mutationKey: PICKS_KEY,
    scope: PREFERENCES_SCOPE,
    onMutate: () => setError(null),
    onError: (failure) => setError(failure.message),
  })
  const { unsaved, readUnsaved } = useUnsaved<UserPreferencesUpdate>(PICKS_KEY)
  if (!prefs.data && prefs.errorUpdateCount > 0)
    return <LoadError title="Your picks could not be loaded" query={prefs} />

  const { regions = [], desks = [], topics = [] } = Object.assign({}, prefs.data, ...unsaved)
  // A save sends the whole list, so without the saved one a tap would erase the reader's picks.
  const busy = !prefs.data
  function pick<K extends Section>(section: K, item: UserPreferences[K][number]) {
    const picks: UserPreferences = Object.assign({}, prefs.data, ...readUnsaved())
    save.mutate({ [section]: toggle<unknown>(picks[section], item) })
  }
  return (
    <div className="flex flex-col gap-6">
      {sections.includes('regions') ? (
        <Chips
          label="Regions"
          options={REGIONS}
          labelOf={(r: Region) => REGION_LABELS[r]}
          selected={regions}
          disabled={busy}
          onToggle={(r) => pick('regions', r)}
        />
      ) : null}
      {sections.includes('desks') ? (
        <Chips
          label="Desks"
          options={DESKS}
          labelOf={(d: Desk) => DESK_LABELS[d]}
          selected={desks}
          disabled={busy}
          onToggle={(d) => pick('desks', d)}
        />
      ) : null}
      {sections.includes('topics') ? (
        <div className="flex flex-col gap-4">
          <p className="type-label">Topics</p>
          {DESKS.map((d) => (
            <Chips
              key={d}
              label={DESK_LABELS[d]}
              options={TOPICS.filter((t) => TOPIC_DESK[t] === d)}
              labelOf={(t: Topic) => TOPIC_LABELS[t]}
              selected={topics}
              disabled={busy}
              onToggle={(t) => pick('topics', t)}
            />
          ))}
        </div>
      ) : null}
      {error ? (
        <Notice tone="error" title="Your last pick was not saved">
          {error} Try again.
        </Notice>
      ) : null}
    </div>
  )
}
