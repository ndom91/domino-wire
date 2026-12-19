import { schema } from '@dn/db'
import { concatWav, countryFromHeader, formatDate, plural, spokenDate } from '@dn/domain'
import {
  type ApiErrorBody,
  type ApiErrorCode,
  assessmentRequestSchema,
  feedbackRequestSchema,
  followRequestSchema,
  mutedPublisherRequestSchema,
  opsActionSchema,
  previewTypeSchema,
  pushSubscriptionRequestSchema,
  readRequestSchema,
  regionSchema,
  type StoryDetail,
  searchQuerySchema,
  signalsRequestSchema,
  summaryEditRequestSchema,
  userPreferencesUpdateSchema,
} from '@dn/schemas'
import { eq } from 'drizzle-orm'
import { z } from 'zod/mini'
import { createAssessment, listEvidence, publisherIdBySlug } from '../assessments.ts'
import { AUDIO_BRIEFING_STORY_LIMIT, selectAudioStories } from '../audio-briefing-selection.ts'
import { getBriefing } from '../briefing.ts'
import type { ServerContext } from '../context.ts'
import { listHiddenStories, listSignals, setFeedback, updateSignals } from '../feedback.ts'
import { listFollows, setFollow } from '../follows.ts'
import { FOR_YOU_PAGE_SIZE, getForYou } from '../for-you.ts'
import { getEdition, getFrontPage } from '../front.ts'
import { getInsights } from '../insights.ts'
import { getLocalFeed } from '../local.ts'
import { getMatchHealth } from '../match-health.ts'
import { listMutedPublishers, setMutedPublisher } from '../muted-publishers.ts'
import { getNarrative, listNarratives } from '../narratives.ts'
import { getOpsStatus, listFailedJobs, runOpsAction } from '../ops.ts'
import { ensureStoryContext } from '../optional-enrichment.ts'
import { getPreferences, recordRead, savePreferences } from '../preferences.ts'
import { getPreview, narrativePreview, storyPreview } from '../previews.ts'
import { getPublisher, listPublishers, publisherDomainBySlug } from '../publishers.ts'
import {
  pushSubscriptionRegistered,
  removePushSubscription,
  savePushSubscription,
} from '../push-subscriptions.ts'
import { searchAll } from '../search/search.ts'
import { createSpeechProvider } from '../speech-provider.ts'
import { getStory, loadStory, resolveStory } from '../story-detail.ts'
import { listStories } from '../story-list.ts'
import { DomainError, editSummary } from '../story-service.ts'
import { listNarrativeUpdates, listStoryUpdates } from '../story-updates.ts'

// Cursor format: "<ISO timestamp>|<story id>" (see listStories).
const storyListQuery = z.object({
  cursor: z.optional(z.string().check(z.regex(/^\d{4}-\d{2}-\d{2}T[^|]+\|.+$/))),
  limit: z._default(z.coerce.number().check(z.int(), z.gte(1), z.lte(100)), 30),
  region: z.optional(regionSchema),
})

// Cursor = offset into the ranked window (see getForYou).
const forYouQuery = z.object({
  cursor: z.optional(z.string()),
  limit: z._default(
    z.coerce.number().check(z.int(), z.gte(1), z.lte(FOR_YOU_PAGE_SIZE)),
    FOR_YOU_PAGE_SIZE,
  ),
})

const localQuery = z.object({
  cursor: z.optional(z.string().check(z.regex(/^[123]\|\d{4}-\d{2}-\d{2}T[^|]+\|.+$/))),
  limit: z._default(z.coerce.number().check(z.int(), z.gte(1), z.lte(100)), 30),
})

export type Session = Awaited<ReturnType<ServerContext['auth']['api']['getSession']>>

async function publisherIdOf(ctx: ServerContext, slug: string | undefined) {
  const id = await publisherIdBySlug(ctx.db, slug ?? '')
  if (!id) throw new HttpError('not_found', 'publisher not found')
  return id
}

const STATUS: Record<ApiErrorCode, number> = {
  bad_request: 400,
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  rate_limited: 429,
  unavailable: 503,
  internal: 500,
}

class HttpError extends Error {
  constructor(
    readonly code: ApiErrorCode,
    message: string,
    readonly issues?: ApiErrorBody['error']['issues'],
  ) {
    super(message)
  }
}

// Each audio briefing is a GPU generation plus a speech call, and sign-up is public.
// shortcut: in-memory, so limits and jobs are per web process; move to Postgres if web scales out.
const AUDIO_BRIEFINGS_PER_HOUR = 10
const HOUR_MS = 60 * 60 * 1000
// A finished briefing stays this long, so a reader who left the page can still collect it.
const AUDIO_BRIEFING_KEEP_MS = 10 * 60 * 1000
const audioBriefingStarts = new Map<string, number[]>()

type AudioBriefingEvent = { type: 'selected' | 'stage' | 'audio' | 'result' | 'error' } & Record<
  string,
  unknown
>
interface AudioBriefingJob {
  events: AudioBriefingEvent[]
  listeners: Set<(event: AudioBriefingEvent) => void>
  abort: AbortController
  done: Promise<void>
}
// Jobs outlive the request that started them: a reload or navigation reattaches instead of
// failing with "already being prepared".
const audioBriefingJobs = new Map<string, AudioBriefingJob>()
const isFinal = (event: AudioBriefingEvent) => event.type === 'result' || event.type === 'error'

function runningAudioBriefing(userId: string) {
  const job = audioBriefingJobs.get(userId)
  return job && !job.events.some(isFinal) ? job : undefined
}

function startAudioBriefing(
  userId: string,
  first: AudioBriefingEvent,
  generate: (signal: AbortSignal, emit: (event: AudioBriefingEvent) => void) => Promise<object>,
) {
  const now = Date.now()
  const recent = (audioBriefingStarts.get(userId) ?? []).filter((t) => now - t < HOUR_MS)
  if (recent.length >= AUDIO_BRIEFINGS_PER_HOUR)
    throw new HttpError(
      'rate_limited',
      'You’ve prepared a lot of briefings this hour. Please try again later.',
    )
  recent.push(now)
  audioBriefingStarts.set(userId, recent)
  const job: AudioBriefingJob = {
    events: [],
    listeners: new Set(),
    abort: new AbortController(),
    done: Promise.resolve(),
  }
  const emit = (event: AudioBriefingEvent) => {
    job.events.push(event)
    for (const listener of job.listeners) listener(event)
  }
  emit(first)
  audioBriefingJobs.set(userId, job)
  job.done = (async () => {
    try {
      const result = await generate(job.abort.signal, emit)
      emit({ type: 'result', ...result })
      setTimeout(() => {
        if (audioBriefingJobs.get(userId) === job) audioBriefingJobs.delete(userId)
      }, AUDIO_BRIEFING_KEEP_MS).unref()
    } catch (error) {
      if (audioBriefingJobs.get(userId) === job) audioBriefingJobs.delete(userId)
      emit({
        type: 'error',
        message:
          error instanceof HttpError
            ? error.message
            : 'Could not prepare your briefing. Please try again.',
      })
    }
  })()
  return job
}

async function audioBriefingJson(job: AudioBriefingJob) {
  await job.done
  // done always ends with a final event.
  const { type, ...last } = job.events[job.events.length - 1] as AudioBriefingEvent
  if (type !== 'result') throw new HttpError('unavailable', String(last.message))
  return json(last)
}

// With `chunks`, the reader gets each paragraph's audio as it is recorded, and a result
// without the joined audio. Without it, only the result carries audio (older app builds).
function streamAudioBriefing(job: AudioBriefingJob, chunks: boolean) {
  const encoder = new TextEncoder()
  let listener = (_event: AudioBriefingEvent) => {}
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      listener = (event) => {
        if (event.type === 'audio' && !chunks) return
        const sent = chunks && event.type === 'result' ? { ...event, audio: undefined } : event
        controller.enqueue(encoder.encode(`${JSON.stringify(sent)}\n`))
        if (!isFinal(event)) return
        job.listeners.delete(listener)
        controller.close()
      }
      job.listeners.add(listener)
      for (const event of [...job.events]) listener(event)
    },
    // Leaving only detaches this reader; the job keeps running for the next one.
    cancel() {
      job.listeners.delete(listener)
    },
  })
  return new Response(stream, {
    headers: {
      'content-type': 'application/x-ndjson',
      'cache-control': 'no-store',
      'x-accel-buffering': 'no',
    },
  })
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })

function errorResponse(error: unknown) {
  let err: HttpError
  if (error instanceof HttpError) err = error
  else if (error instanceof DomainError) err = new HttpError(error.code, error.message)
  else if (error instanceof z.core.$ZodError) {
    err = new HttpError(
      'bad_request',
      'invalid request',
      error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    )
  } else {
    console.error('[api] unhandled error', error)
    err = new HttpError('internal', 'internal error')
  }
  const body: ApiErrorBody = { error: { code: err.code, message: err.message, issues: err.issues } }
  return json(body, STATUS[err.code])
}

async function readJson<T>(request: Request, parser: z.ZodMiniType<T>): Promise<T> {
  let raw: unknown
  try {
    raw = await request.json()
  } catch {
    throw new HttpError('bad_request', 'body must be JSON')
  }
  return parser.parse(raw)
}

interface Route {
  method: 'GET' | 'POST'
  pattern: URLPattern
  adminOnly: boolean
  /** No session needed (and none read), so shared caches can store the response. */
  public: boolean
  handler: (args: {
    ctx: ServerContext
    request: Request
    url: URL
    params: Record<string, string | undefined>
    userId: string
  }) => Promise<Response>
}

const route = (
  method: Route['method'],
  pathname: string,
  handler: Route['handler'],
  { adminOnly = false, public: isPublic = false } = {},
): Route => ({
  method,
  pattern: new URLPattern({ pathname }),
  adminOnly,
  public: isPublic,
  handler,
})

// Logos rarely change, so browsers and Cloudflare may keep them for a year (see logos.ts).
const LOGO_CACHE = 'public, max-age=31536000, immutable'
// logo.dev has no logo for this publisher (or the slug is unknown): keep the 404 for a day.
const NO_LOGO_CACHE = 'public, max-age=86400'

const frontQuery = z.object({ region: z.optional(regionSchema) })

const routes: Route[] = [
  // Public: keyed by our publisher slug, never a domain, so it can't be used as a general
  // logo service. Unknown slugs never reach logo.dev.
  route(
    'GET',
    '/api/v1/logos/:slug.webp',
    async ({ ctx, params }) => {
      const domain = await publisherDomainBySlug(ctx.db, params.slug ?? '')
      const result = domain ? await ctx.logos.get(domain) : null
      if (result?.logo)
        return new Response(result.logo.bytes, {
          headers: { 'content-type': result.logo.contentType, 'cache-control': LOGO_CACHE },
        })
      // A passing failure (rate limit, outage, no key) must not be pinned at Cloudflare.
      const cache = !result || result.missing === 'none' ? NO_LOGO_CACHE : 'no-store'
      return new Response(null, { status: 404, headers: { 'cache-control': cache } })
    },
    { public: true },
  ),
  // Public liveness probe for Compose and the proxy: the app is up and Postgres answers.
  route(
    'GET',
    '/api/v1/health',
    async ({ ctx }) => {
      await ctx.pool.query('select 1')
      return json({ ok: true })
    },
    { public: true },
  ),
  // Public: what a signed-out visitor or a link-preview crawler sees (see previews.ts).
  route(
    'GET',
    '/api/v1/previews/:type/:slug',
    async ({ ctx, params }) => {
      const type = previewTypeSchema.safeParse(params.type)
      const preview = type.success ? await getPreview(ctx.db, type.data, params.slug ?? '') : null
      if (!preview) throw new HttpError('not_found', 'nothing to preview')
      return json(preview)
    },
    { public: true },
  ),
  // Public share image (og:image). The URL carries ?v=<preview version>, so a new summary
  // gets a new URL and each version can be cached for good. Publishers use their logo instead;
  // /api/v1/og/site/default.png is the site-wide card.
  route(
    'GET',
    '/api/v1/og/:type/:slug.png',
    async ({ ctx, params }) => {
      const notFound = () =>
        new Response(null, { status: 404, headers: { 'cache-control': NO_LOGO_CACHE } })
      const slug = params.slug ?? ''
      // Loaded on demand: satori, resvg and the fonts stay out of every other request.
      const { renderShareCard, storyFootnote } = await import('../og/card.ts')
      if (params.type === 'story') {
        const story = await getStory(ctx.db, slug)
        if (!story) return notFound()
        const png = await renderShareCard({
          ...storyPreview(story),
          ...storyFootnote(
            story.sources.map((s) => s.publisher.name),
            story.publishedAt ?? story.lastUpdatedAt,
          ),
        })
        return new Response(new Uint8Array(png), {
          headers: { 'content-type': 'image/png', 'cache-control': LOGO_CACHE },
        })
      }
      if (params.type === 'narrative') {
        const narrative = await getNarrative(ctx.db, slug)
        if (!narrative) return notFound()
        const png = await renderShareCard({
          ...narrativePreview(narrative),
          footnote: plural(narrative.stories.length, 'story', 'stories'),
          date: formatDate(narrative.updatedAt),
        })
        return new Response(new Uint8Array(png), {
          headers: { 'content-type': 'image/png', 'cache-control': LOGO_CACHE },
        })
      }
      // The site-wide card: public pages and the fallback for everything else.
      if (params.type === 'site' && slug === 'default') {
        const png = await renderShareCard({
          title: 'Follow the news as it falls',
          kicker: 'Domino Wire',
          description: 'One story, every source, and what came next.',
          desk: null,
          footnote: 'Every publisher, one story',
          date: '',
        })
        return new Response(new Uint8Array(png), {
          headers: { 'content-type': 'image/png', 'cache-control': LOGO_CACHE },
        })
      }
      return notFound()
    },
    { public: true },
  ),
  route('GET', '/api/v1/front', async ({ ctx, url, userId }) => {
    const { region } = frontQuery.parse(Object.fromEntries(url.searchParams))
    const { regions } = await getPreferences(ctx.db, userId)
    return json(await getFrontPage(ctx.db, { region, regions }))
  }),
  route('GET', '/api/v1/edition', async ({ ctx }) => json(await getEdition(ctx.db))),
  route('GET', '/api/v1/stories', async ({ ctx, url }) =>
    json(await listStories(ctx.db, storyListQuery.parse(Object.fromEntries(url.searchParams)))),
  ),
  route('GET', '/api/v1/stories/:id', async ({ ctx, params }) => {
    const target = await resolveStory(ctx.db, params.id ?? '')
    if (!target?.publishedAt) throw new HttpError('not_found', 'story not found')
    let context: NonNullable<StoryDetail['enrichment']>['context'] | undefined
    if (target.currentSummaryId) {
      try {
        context = await ensureStoryContext(ctx, target.id, target.currentSummaryId)
      } catch (error) {
        console.error(
          `[story_enrichment] ${target.id} admission failed: ${(error as Error).message}`,
        )
        context = 'failed'
      }
    }
    // Read the Story after admission: its summary may have changed meanwhile.
    const story = await loadStory(ctx.db, target.id)
    if (!story) throw new HttpError('not_found', 'story not found')
    if (story.summary?.versionId !== target.currentSummaryId) context = 'pending'
    // App builds up to 0.8.3 reject a story without `claims` and `enrichment.claims`, though
    // claims are no longer generated. Remove both once those builds are no longer in use.
    return json({ ...story, claims: [], enrichment: context && { context, claims: 'ready' } })
  }),
  route('GET', '/api/v1/stories/:id/updates', async ({ ctx, params }) => {
    const updates = await listStoryUpdates(ctx.db, params.id ?? '')
    if (!updates) throw new HttpError('not_found', 'story not found')
    return json(updates)
  }),
  route(
    'POST',
    '/api/v1/stories/:id/summary',
    async ({ ctx, request, params, userId }) => {
      if (!ctx.config.enableSummaryEditing)
        throw new HttpError('forbidden', 'summary editing is disabled')
      const body = await readJson(request, summaryEditRequestSchema)
      const target = await resolveStory(ctx.db, params.id ?? '')
      if (!target) throw new HttpError('not_found', 'story not found')
      await ctx.db.transaction((tx) => editSummary(tx, { storyId: target.id, userId, ...body }))
      // The edit cleared context for the old wording; the next view regenerates it.
      return json(await loadStory(ctx.db, target.id))
    },
    { adminOnly: true },
  ),
  route('GET', '/api/v1/narratives', async ({ ctx }) => json(await listNarratives(ctx.db))),
  route('GET', '/api/v1/narratives/:id', async ({ ctx, params }) => {
    const narrative = await getNarrative(ctx.db, params.id ?? '')
    if (!narrative) throw new HttpError('not_found', 'narrative not found')
    return json(narrative)
  }),
  route('GET', '/api/v1/narratives/:id/updates', async ({ ctx, params }) => {
    const updates = await listNarrativeUpdates(ctx.db, params.id ?? '')
    if (!updates) throw new HttpError('not_found', 'narrative not found')
    return json(updates)
  }),
  route('GET', '/api/v1/publishers', async ({ ctx }) => json(await listPublishers(ctx.db))),
  route('GET', '/api/v1/publishers/:slug', async ({ ctx, params }) => {
    const publisher = await getPublisher(ctx.db, params.slug ?? '')
    if (!publisher) throw new HttpError('not_found', 'publisher not found')
    return json(publisher)
  }),
  route('GET', '/api/v1/search', async ({ ctx, url }) => {
    const query = searchQuerySchema.parse(Object.fromEntries(url.searchParams))
    try {
      return json(await searchAll(ctx.db, ctx.ts, ctx.inference.embeddings, query))
    } catch (error) {
      console.error('[api] search failed', error)
      throw new HttpError('unavailable', 'search is temporarily unavailable')
    }
  }),
  route('GET', '/api/v1/me/preferences', async ({ ctx, userId }) =>
    json(await getPreferences(ctx.db, userId)),
  ),
  route('POST', '/api/v1/me/preferences', async ({ ctx, request, userId }) =>
    json(
      await savePreferences(ctx.db, userId, await readJson(request, userPreferencesUpdateSchema)),
    ),
  ),
  route('GET', '/api/v1/me/follows', async ({ ctx, userId }) =>
    json(await listFollows(ctx.db, userId)),
  ),
  route('GET', '/api/v1/me/muted-publishers', async ({ ctx, userId }) =>
    json(await listMutedPublishers(ctx.db, userId)),
  ),
  route('POST', '/api/v1/me/muted-publishers', async ({ ctx, request, userId }) =>
    json(
      await setMutedPublisher(ctx.db, userId, await readJson(request, mutedPublisherRequestSchema)),
    ),
  ),
  route('POST', '/api/v1/me/follows', async ({ ctx, request, userId }) =>
    json(await setFollow(ctx.db, userId, await readJson(request, followRequestSchema))),
  ),
  route('POST', '/api/v1/me/feedback', async ({ ctx, request, userId }) =>
    json(await setFeedback(ctx.db, userId, await readJson(request, feedbackRequestSchema))),
  ),
  route('GET', '/api/v1/me/push-subscriptions', async ({ ctx, url, userId }) => {
    const { token } = pushSubscriptionRequestSchema.parse(Object.fromEntries(url.searchParams))
    return json({ registered: await pushSubscriptionRegistered(ctx.db, userId, token) })
  }),
  route('POST', '/api/v1/me/push-subscriptions', async ({ ctx, request, userId }) => {
    const { token } = await readJson(request, pushSubscriptionRequestSchema)
    await savePushSubscription(ctx.db, userId, token)
    return json({ saved: true })
  }),
  route('POST', '/api/v1/me/push-subscriptions/remove', async ({ ctx, request, userId }) => {
    const { token } = await readJson(request, pushSubscriptionRequestSchema)
    await removePushSubscription(ctx.db, userId, token)
    return json({ removed: true })
  }),
  route('GET', '/api/v1/me/hidden-stories', async ({ ctx, userId }) =>
    json(await listHiddenStories(ctx.db, userId)),
  ),
  route('GET', '/api/v1/me/signals', async ({ ctx, userId }) =>
    json(await listSignals(ctx.db, userId)),
  ),
  route('POST', '/api/v1/me/signals', async ({ ctx, request, userId }) =>
    json(await updateSignals(ctx.db, userId, await readJson(request, signalsRequestSchema))),
  ),
  route('GET', '/api/v1/for-you', async ({ ctx, url, userId }) =>
    json(await getForYou(ctx.db, userId, forYouQuery.parse(Object.fromEntries(url.searchParams)))),
  ),
  // Throwaway audio prototype: build the script from the authenticated reader's feed,
  // never from client-provided text. Audio lives only in memory, briefly (see the job map).
  route('POST', '/api/v1/briefing/audio-prototype', async ({ ctx, url, userId, request }) => {
    const speech = createSpeechProvider()
    if (!speech) throw new HttpError('unavailable', 'Audio briefing is not configured')
    const wantsStream = request.headers.get('accept')?.includes('application/x-ndjson')
    const chunks = url.searchParams.get('chunks') === '1'
    const running = runningAudioBriefing(userId)
    if (running)
      return wantsStream ? streamAudioBriefing(running, chunks) : audioBriefingJson(running)
    const { emotionCues, prepare, synthesize } = speech
    const { timeZone } = await readJson(
      request,
      z.object({ timeZone: z.optional(z.string().check(z.maxLength(100))) }),
    )
    let date: string
    try {
      date = spokenDate(new Date(), timeZone || 'UTC')
    } catch {
      throw new HttpError('bad_request', 'Invalid time zone')
    }
    const [feed, users, preferences] = await Promise.all([
      getForYou(ctx.db, userId, { limit: AUDIO_BRIEFING_STORY_LIMIT }),
      ctx.db
        .select({ name: schema.authUser.name })
        .from(schema.authUser)
        .where(eq(schema.authUser.id, userId))
        .limit(1),
      getPreferences(ctx.db, userId),
    ])
    const stories = selectAudioStories(feed.items)
    if (!stories.length) throw new HttpError('not_found', 'No stories with summaries are available')
    const selected = stories.map(({ story }) => ({ title: story.title, slug: story.slug }))
    async function generate(signal: AbortSignal, emit: (event: AudioBriefingEvent) => void) {
      emit({ type: 'stage', stage: 'writing' })
      let recording: ReturnType<typeof prepare>
      try {
        const script = await ctx.inference.generation.writeAudioBriefing({
          stories: stories.map(({ story }) => story),
          greeting: { name: users[0]?.name ?? '', date },
          style: preferences.audioBriefingStyle,
          emotionCues,
          signal,
        })
        recording = prepare(script, preferences.audioBriefingStyle)
      } catch (error) {
        console.error('[audio-prototype] script generation failed', error)
        throw new HttpError('unavailable', 'Could not write your briefing. Please try again.')
      }
      // The script is done before recording starts, so the player can show it while it records.
      const { transcript, parts } = recording
      emit({ type: 'stage', stage: 'recording', transcript })
      // Start playback as soon as the first speech request finishes.
      const recorded: Buffer[] = []
      let contentType = 'audio/wav'
      let audio: string
      try {
        for (const [index, text] of parts.entries()) {
          const chunk = await synthesize(text, signal, preferences.audioBriefingStyle)
          recorded.push(chunk.bytes)
          contentType = chunk.contentType
          emit({ type: 'audio', index, audio: chunk.bytes.toString('base64'), contentType })
        }
        audio = Buffer.from(concatWav(recorded)).toString('base64')
      } catch (error) {
        console.error('[audio-prototype] speech generation failed', error)
        throw new HttpError('unavailable', 'Audio generation failed. Please try again.')
      }
      return { transcript, audio, contentType, stories: selected }
    }
    const job = startAudioBriefing(userId, { type: 'selected', stories: selected }, generate)
    return wantsStream ? streamAudioBriefing(job, chunks) : audioBriefingJson(job)
  }),
  // Reattach to a briefing that is still being prepared or finished in the last few minutes.
  route('GET', '/api/v1/briefing/audio-prototype', async ({ url, userId }) => {
    const job = audioBriefingJobs.get(userId)
    if (!job) throw new HttpError('not_found', 'No briefing is being prepared')
    return streamAudioBriefing(job, url.searchParams.get('chunks') === '1')
  }),
  route('POST', '/api/v1/briefing/audio-prototype/cancel', async ({ userId }) => {
    const job = runningAudioBriefing(userId)
    if (job) {
      audioBriefingJobs.delete(userId)
      job.abort.abort()
    }
    return new Response(null, { status: 204 })
  }),
  route('GET', '/api/v1/local', async ({ ctx, request, url, userId }) => {
    const { locality: saved } = await getPreferences(ctx.db, userId)
    const requestCountry = countryFromHeader(request.headers.get('cf-ipcountry'))
    const locality =
      saved ?? (requestCountry ? { city: null, county: null, country: requestCountry } : null)
    return json(
      await getLocalFeed(
        ctx.db,
        locality,
        saved ? 'saved' : requestCountry ? 'request' : null,
        localQuery.parse(Object.fromEntries(url.searchParams)),
      ),
    )
  }),
  route('GET', '/api/v1/briefing', async ({ ctx, userId }) =>
    json(await getBriefing(ctx.db, userId)),
  ),
  route('POST', '/api/v1/me/reads', async ({ ctx, request, userId }) => {
    const { storyId } = await readJson(request, readRequestSchema)
    return json({ recorded: await recordRead(ctx.db, userId, storyId) })
  }),
  route('GET', '/api/v1/me/insights', async ({ ctx, request, userId }) =>
    json(await getInsights(ctx.db, userId, countryFromHeader(request.headers.get('cf-ipcountry')))),
  ),
  route(
    'GET',
    '/api/v1/publishers/:slug/evidence',
    async ({ ctx, params }) =>
      json(await listEvidence(ctx.db, await publisherIdOf(ctx, params.slug))),
    { adminOnly: true },
  ),
  route(
    'POST',
    '/api/v1/publishers/:slug/assessment',
    async ({ ctx, request, params, userId }) => {
      const body = await readJson(request, assessmentRequestSchema)
      const publisherId = await publisherIdOf(ctx, params.slug)
      return json(
        await createAssessment(ctx.db, { publisherId, reviewedBy: userId, request: body }),
      )
    },
    { adminOnly: true },
  ),
  route('GET', '/api/v1/ops/status', async ({ ctx }) => json(await getOpsStatus(ctx)), {
    adminOnly: true,
  }),
  route('GET', '/api/v1/ops/match-health', async ({ ctx }) => json(await getMatchHealth(ctx)), {
    adminOnly: true,
  }),
  route(
    'GET',
    '/api/v1/ops/failed',
    async ({ ctx, url }) =>
      json(
        await listFailedJobs(ctx, {
          queue: url.searchParams.get('queue') || undefined,
          cursor: url.searchParams.get('cursor') || undefined,
        }),
      ),
    { adminOnly: true },
  ),
  route(
    'POST',
    '/api/v1/ops/actions',
    async ({ ctx, request }) => {
      const result = await runOpsAction(ctx, await readJson(request, opsActionSchema))
      return json({ ok: true, ...result })
    },
    { adminOnly: true },
  ),
]

/**
 * Versioned JSON API, independent of TanStack Start so it can be mounted anywhere and
 * exercised directly in contract tests. Every route requires a session (cookie or bearer),
 * except the few marked public.
 */
export async function handleApiRequest(
  ctx: ServerContext,
  request: Request,
  // SSR passes the page request's session, so in-process calls don't each look it up again.
  session?: Promise<Session | null>,
): Promise<Response> {
  try {
    const url = new URL(request.url)
    const candidates = routes.filter((r) => r.pattern.test({ pathname: url.pathname }))
    if (candidates.length === 0) throw new HttpError('not_found', 'no such endpoint')
    const match = candidates.find((r) => r.method === request.method)
    if (!match) throw new HttpError('bad_request', `method ${request.method} not allowed`)

    const params = match.pattern.exec({ pathname: url.pathname })?.pathname.groups ?? {}
    if (match.public) return await match.handler({ ctx, request, url, params, userId: '' })

    const user = (await (session ?? ctx.auth.api.getSession({ headers: request.headers })))?.user
    if (!user) throw new HttpError('unauthorized', 'sign in required')
    if (match.adminOnly && user.role !== 'admin') throw new HttpError('forbidden', 'admin only')

    return await match.handler({ ctx, request, url, params, userId: user.id })
  } catch (error) {
    return errorResponse(error)
  }
}
