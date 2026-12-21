import { groupByHomeRegion } from '@dn/domain'
import { savePreferencesMutation, setFollowMutation } from '@dn/queries'
import type { FollowRequest } from '@dn/schemas'
import { Button, Notice } from '@dn/ui'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { createFileRoute, useNavigate } from '@tanstack/react-router'
import { useState } from 'react'
import { z } from 'zod/mini'
import { Chips, FeedPicks } from '../components/feed-picks.tsx'
import { LoadError } from '../components/load-error.tsx'
import { Page } from '../components/page.tsx'
import { api, queries } from '../lib/api.ts'
import { PREFERENCES_SCOPE, useUnsaved } from '../lib/queued-saves.ts'
import { safeNext } from '../lib/session.ts'

export const Route = createFileRoute('/onboarding')({
  validateSearch: z.object({ next: z.optional(z.string()) }),
  // The first step's chips render selected and enabled in the server HTML.
  loader: ({ context }) => context.queryClient.prefetchQuery(queries.preferences()),
  head: () => ({ meta: [{ title: 'Welcome · Domino Wire' }] }),
  component: OnboardingPage,
})

const STEPS = [
  {
    title: 'Where do you follow the news?',
    text: 'Stories about these regions lead your front page and rank higher in Briefing.',
  },
  {
    title: 'What do you want more of?',
    text: 'Pick broad desks, specific topics, or both. You can change these any time on your account page.',
  },
  {
    title: 'Follow a few publishers',
    text: 'Stories they cover rank higher in Briefing. Nothing else is hidden.',
  },
] as const

/** First-run setup: three skippable steps, shown once. Every pick saves as it's made. */
function OnboardingPage() {
  const { next } = Route.useSearch()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  // Same scope as the picks: it waits for any still saving, so Briefing opens with all of them.
  const finish = useMutation({
    ...savePreferencesMutation(api, queryClient),
    scope: PREFERENCES_SCOPE,
  })
  const [step, setStep] = useState(0)
  const last = step === STEPS.length - 1
  const current = STEPS[step] ?? STEPS[0]
  const target = safeNext(next, '/briefing')

  function done() {
    finish.mutate({ onboarded: true }, { onSuccess: () => navigate({ to: target, replace: true }) })
  }

  return (
    <Page className="max-w-reading!">
      <p className="type-label text-text-muted">
        Step {step + 1} of {STEPS.length}
      </p>
      <h1 className="mt-2 type-headline-lg">{current.title}</h1>
      <p className="mt-3 mb-8 text-md text-text-secondary">{current.text}</p>

      {step === 0 ? <FeedPicks sections={['regions']} /> : null}
      {step === 1 ? <FeedPicks sections={['desks', 'topics']} /> : null}
      {step === 2 ? <PublisherPicker /> : null}

      <div className="mt-10 flex flex-wrap items-center gap-4 border-t-2 border-rule pt-6">
        {step > 0 ? (
          <Button variant="ghost" onClick={() => setStep(step - 1)}>
            Back
          </Button>
        ) : null}
        {last ? (
          <Button variant="primary" loading={finish.isPending} onClick={done}>
            Show my feed
          </Button>
        ) : (
          <Button variant="primary" onClick={() => setStep(step + 1)}>
            Next
          </Button>
        )}
        <Button variant="ghost" disabled={finish.isPending} onClick={done} className="ml-auto">
          Skip for now
        </Button>
      </div>
      {finish.isError ? (
        <Notice tone="error" title="Could not save" className="mt-4">
          {finish.error.message}
        </Notice>
      ) : null}
    </Page>
  )
}

const FOLLOWS_KEY = ['me', 'follows', 'onboarding'] as const

function applyFollows(saved: string[], changes: FollowRequest[]) {
  const ids = new Set(saved)
  for (const { targetId, follow } of changes) {
    if (follow) ids.add(targetId)
    else ids.delete(targetId)
  }
  return [...ids]
}

/** Newsrooms grouped by region as follow chips, like the other steps. Official sources are left out. */
function PublisherPicker() {
  const queryClient = useQueryClient()
  const publishers = useQuery(queries.publishers())
  const follows = useQuery(queries.follows())
  const [error, setError] = useState<string | null>(null)
  const save = useMutation({
    ...setFollowMutation(api, queryClient),
    mutationKey: FOLLOWS_KEY,
    scope: PREFERENCES_SCOPE,
    onMutate: () => setError(null),
    onError: (failure) => setError(failure.message),
  })
  const { unsaved, readUnsaved } = useUnsaved<FollowRequest>(FOLLOWS_KEY)
  if (publishers.isPending) return <p className="text-text-muted">Loading publishers…</p>
  if (publishers.isError) {
    return (
      <Notice tone="error" title="Publishers could not be loaded">
        You can follow publishers later from their pages.
      </Notice>
    )
  }
  if (!follows.data && follows.errorUpdateCount > 0)
    return <LoadError title="Your follows could not be loaded" query={follows} />
  const saved = (follows.data?.items ?? [])
    .filter((f) => f.targetType === 'publisher')
    .map((f) => f.id)
  const followed = applyFollows(saved, unsaved)
  const newsrooms = publishers.data.items
    .filter((p) => p.kind === 'newsroom')
    .toSorted((a, b) => a.name.localeCompare(b.name))
  const nameOf = new Map(newsrooms.map((p) => [p.id, p.name]))
  return (
    <div className="flex flex-col gap-6">
      {groupByHomeRegion(newsrooms).map(({ region, label, items }) => (
        <Chips
          key={region}
          label={label}
          options={items.map((p) => p.id)}
          labelOf={(id) => nameOf.get(id) ?? id}
          selected={followed}
          disabled={follows.isPending}
          onToggle={(id) =>
            save.mutate({
              targetType: 'publisher',
              targetId: id,
              follow: !applyFollows(saved, readUnsaved()).includes(id),
            })
          }
        />
      ))}
      {error ? (
        <Notice tone="error" title="Your last pick was not saved">
          {error} Try again.
        </Notice>
      ) : null}
    </div>
  )
}
