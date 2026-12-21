# 006 — Prototype Implementation Notes

**Date:** 2026-10-10
**Status:** Decisions taken while building the first vertical slice (doc 005). Short ADR-style entries; each says what was chosen and why. Revisit any of them freely.

## Workspace and tooling

| Decision | Choice | Why |
| --- | --- | --- |
| Package manager | pnpm workspaces (12.x), Node 26 (pinned in `.node-version`) | Strict, fast, good monorepo support; Node 24+ needed for `URLPattern`, `tls.setDefaultCACertificates`, `--env-file`. |
| Running TypeScript | Workspace packages export `.ts` source; Node processes run via `tsx`; the web app is bundled by Vite | No per-package build step to maintain. |
| Formatting/linting | Biome 2.5 only (2 spaces, no semicolons, single quotes) | Per doc 005. |
| Tests | Vitest (unit + integration on a real Postgres `dn_test` DB); Playwright smoke tests | Integration tests exercise the real triggers and constraints. |
| TypeScript | 7.0 (`tsc` per package via `pnpm typecheck`) | Latest stable. |

## Repository layout (deviation from doc 005 §8, as agreed)

- `packages/schemas` holds both API contracts and inference contracts (doc 004 called it `api-contracts`).
- `packages/server` was added for server-only domain services: auth, read models, story write services, outbox, search projection, the `/api/v1` router and ops. `packages/domain` stays pure and platform-neutral.
- `packages/jobs` holds the whole pipeline (ingest, embed, match, summarise, relate, backfill admission, worker runtime).
- `apps/worker` has three entry points: `worker.ts`, `indexer.ts` (separate Compose service), and `cli.ts`.
- No `packages/search` or `packages/shared`; search code lives in `packages/server/src/search`.

## Data model choices

- **IDs:** prefixed, time-sortable strings (`sty_…`, `art_…`), generated in `@dn/domain`.
- **Story publication:** `story.published_at` (null = unpublished). A Postgres trigger refuses to set it without an active `story_article`; the service layer only publishes after a grounded summary is recorded.
- **Append-only tables:** `observation`, `article_revision`, `story_summary_version` reject `UPDATE`/`DELETE` via triggers. Observation deletion for legal/privacy reasons needs `SET LOCAL dn.allow_observation_delete = 'on'`.
- **One active story per article:** partial unique index on `story_article(article_id) WHERE removed_at IS NULL`.
- **Edge direction:** `story_relationship.from_story_id` is always the *newer* Story. Temporal relations (`follows`, `branches_from`, `responds_to`, `corrects`) must point back in time and stay acyclic (`validateNewEdge`). `related_to` is stored once.
- **Summaries:** each version is immutable; `story.current_summary_id` points at the current one. Human edits are a new version with `edited_by_user_id`, and use optimistic concurrency (`basedOnVersionId` must be current, else `409 conflict`).
- **Staleness:** `story.input_fingerprint` = hash of the active articles' latest revision IDs. A generated summary is recorded only if its fingerprint is still current and differs from the current version's (so retries and stale jobs never overwrite).
- **Embeddings:** stored canonically in Postgres (`article_embedding`, `story.embedding`, pgvector 768-d) so Typesense can be rebuilt without re-embedding. Matching finds neighbour articles in Postgres with an exact pgvector query over the ±4-day window (`article_reported_at_idx`); until November 2026 it went through a Typesense `articles` collection, which made every match wait for the indexer. Story retrieval (relationships) and search still go through Typesense.
- **Merge/split:** `story_lineage_event`, `story_alias` and `story.merged_into_story_id` exist and old IDs/slugs resolve, but no merge/split operation or UI is implemented yet.
- **Locality:** generated summaries attach up to five event places (city, county/local equivalent and ISO country) to a Story. They describe where the event happens or directly affects, never publisher headquarters. Readers may explicitly save one locality; absent that, the Local API can use the request country without persisting it. Local ranks exact city, then county/local area, then country matches.

## Pipeline

```text
poll_feed ──► article + revision + observation ──(same tx)──► embed_article
embed_article ──► article_embedding ──► match_article
match_article ──► attach to Story | new Story ──► summary_debounce ──► release_summary_debounce
close concurrent follower ──► match_admission ──► resume_match_article ──► match_article
release_summary_debounce ──► build_story_summary ──► summary version + publish + outbox(story)
initial / forced summary ──► relate_story
authenticated Story detail ──► missing context at interactive priority
relate_story ──► story embedding, typed edges, narrative membership
reconcile_deferred_work (each minute) ──► expired match leases + due summary rows
indexer: outbox ──► Typesense (re-reads Postgres; idempotent)
```

- **Queues:** pg-boss 12 with the `exclusive` policy. The singleton key is `target:fingerprint:pipelineVersion`, so duplicate in-flight work is rejected.
- **Priorities:** `interactive=20`, `fresh=10`, `backfill=0`. The embed, match and summarise queues each have a worker that only takes `priority >= fresh` (reserved slots) plus one shared slot, so backfill never uses more than one slot there. Relate runs with a single worker (see below).
- **GPU caps:** an in-process `PriorityLimiter` per model type (`EMBEDDING_CONCURRENCY`, `GENERATION_CONCURRENCY`), served interactive → fresh → backfill.
- **What gets published:** a Story is summarised, and so published, only once `MIN_PUBLISH_OUTLETS` (default 2) distinct **newsroom** publishers cover it. Official sources (agencies, regulators) attach to Stories but never count, so they can't publish alone. The gate sits in the summarise job, which every enqueue path goes through; when another outlet joins, the fingerprint changes and the next job passes. Exclusives no longer appear, so the publisher "Only source" stat was removed. Narratives are listed only with at least 4 published Stories (`MIN_NARRATIVE_STORIES` in `narratives.ts`).
- **Archive items:** in live mode, feed items published more than `MAX_ARTICLE_AGE_DAYS` (default 3) ago are skipped at ingest. Some feeds (CDC) return years of history. Fixture feeds are frozen captures, so the cutoff doesn't apply to them.
- **Backfill:** articles older than `FRESH_WINDOW_HOURS` are marked `pending_backfill`. A once-a-minute producer admits `BACKFILL_ADMIT_PER_MINUTE` of them (newest first) while total queued embeddings stay under 50. Pausing stops admission (ops page or `pnpm cli backfill:pause`).
- **Matching** runs in parallel (reserved fresh slots like embed/summarise). Only the final write is serialised: it takes a Postgres advisory lock, re-checks the candidate Stories, and retries the job if a neighbour joined a Story it never evaluated, so two near-identical articles cannot both create a Story. Very-close articles first seen within two minutes use a durable 45-second admission lease: the oldest runs the normal matcher, followers wait without inference, then run the same matcher once the leader has a Story. Expiry, a separate resume queue and a once-a-minute reconciler recover from failed or lost work; followers are never attached automatically.
- **Summary debounce:** each Story has at most one durable pending summary fingerprint. Another attachment replaces it and restarts the quiet period (5 seconds before first publication, `PUBLISHED_SUMMARY_DEBOUNCE_SECONDS` after publication). The wake-up releases only the latest fingerprint; early wake-ups retry or reschedule, and a once-a-minute reconciler recovers due rows with no live wake. Interactive work bypasses and clears the debounce.
- **Article edits:** a publisher's edit to an article already in a summarised Story counts as new reporting for the materiality check (prefilter, then one short call). It no longer forces a full re-summary and relationship inference.
- **Optional enrichment:** summary generation stays eager; automatic relationship inference remains initial-summary work (forced refreshes can rerun it). Context is lazy (November 2026; it was eager at 3+ publishers before): opening the authenticated Story detail enqueues missing exact-version work at interactive priority, so summary versions nobody opens cost no context call. A completion marker commits in the same transaction as reader data, so the detail query refetches only until output (including a valid empty result) is durable or the exact job fails. A new summary immediately removes prior context links, so lazy regeneration never exposes stale derived text.
- **Relating** runs with concurrency 1, so graph edits do not race. Story embeddings are reused only when both their embedding model and summary version still match. Pair decisions reuse successful relationship interpretations only for the exact two summary versions and source fingerprints, generation model and prompt version; graph rebuilds can therefore replay current decisions without inference, while any changed input or model policy forces a fresh call. Cached positive decisions still pass current-input, temporal and cycle validation before an edge is restored.
- **Narrative titles** are written when a Narrative is created, then again only when it grows past 4, 8, 16… Stories. The prompt asks for titles that still fit months later, so one per joining Story was wasted inference.
- **Retries:** 5 attempts, 60s initial, exponential (about 1, 2, 4, 8 and 16 minutes), capped at an hour: enough for a short inference outage without spending many calls on output the model keeps getting wrong. The local adapter also retries 5xx/429 and network errors twice in-call. Failed jobs stay in pg-boss and appear on the Pipeline page.
- **Transient bodies:** fetched only for publishers with `transient_body_allowed`, held in memory for one inference call, never logged or queued. Outbound links matching primary-document patterns become `source_reference` rows. Of 65 seeded publishers, **10 are `transient_body_allowed`** (Global Voices, Mongabay, Agência Pública and seven official sources under CC BY, OGL or public domain). The rest are `metadata_only` because their licences are non-commercial, unverified or block AI agents. Pages whose author metadata names AP, Reuters or AFP never yield a body. Federal Register and EU Commission pages can't be fetched as plain HTML yet, so they fall back to metadata. Reviews were best-effort, not legal advice (see `policyNote` and `license` in `fixtures/publishers.json`).

## Matching and relationship thresholds (EmbeddingGemma 2, calibrated on the fixture set)

Observed cosine similarities (title + description documents):

- Same event, different outlets: **0.78–0.90**.
- Related but distinct developments: **0.67–0.74**.
- Unrelated news: **0.60–0.66** (the floor is high).

Chosen bands (`THRESHOLDS` in `packages/jobs/src/match.ts`):

| | auto-attach | ask Gemma | new Story / no link |
| --- | --- | --- | --- |
| Article → Story (`local`) | never (≥ 0.93 only marks very close articles for match admission) | ≥ 0.72, top 5 together | < 0.72 |
| Story → Story relate (`local`) | — | ≥ 0.60, top 4 | < 0.60 |

In local mode the model makes every matching decision; embeddings only shortlist. A close neighbour can sit in a mixed Story, so similarity alone never attaches. Fixture mode uses separate, coarser thresholds over hashed bag-of-words vectors.

Prompt lessons from the real-model runs (current versions: `match-story@6`, `classify-relationship@6`):

- **Reactions are separate developments, in both directions.** Backfill admits newest first, so a reaction ("Trump attacks Norway over the Nobel snub") can create a Story before the event it reacts to arrives. The match prompt must say that event-vs-reaction is `related_development` regardless of order; otherwise the original event gets absorbed into the reaction Story.
- **Shared actors are not a link.** A loose relationship prompt connected anything involving Donald Trump. The prompt now requires a specific event, decision or dispute that a reader could name.
- **Known conservative miss:** "Ukraine strikes Russian fuel site after the diesel deal" is not linked to the diesel-deal Story. This is acceptable for now (the spec prefers misses over false links); revisit with a larger evaluation set before tuning further.
- Gemma sometimes answers `related` with a null relation; this is stored as `related_to`.

## Search

- Typesense collections are versioned (`stories_<ts>`) behind aliases (`stories`, `narratives`). `pnpm cli search:rebuild` (or the ops button) builds fresh collections from Postgres and swaps the aliases.
- The indexer never trusts event payloads: it re-reads Postgres for the aggregate, so duplicates, replays and out-of-order events converge. `search_projection_state` records applied versions; withdrawn or unpublished aggregates are deleted.
- Search is hybrid (keyword + query embedding, `alpha 0.4`). Gotcha: with externally supplied vectors, `embedding` must **not** be listed in `query_by`; the vector part comes only from `vector_query`. Typesense `multi_search` returns HTTP 200 even when an individual search fails, so the client checks each result's `error` and throws (otherwise failures look like "no results"). If the embedding call fails or takes over 2.5s, it falls back to keyword-only and skips embedding for 60s (circuit breaker). Results report `mode: hybrid | keyword`.
- Typesense only returns candidate IDs and scores; result data is hydrated from Postgres. Documents therefore hold only searchable/filterable fields. Changing a collection schema (`collectionSchema` in `typesense.ts`) requires `pnpm cli search:rebuild` after deploying.
- A minimal `fetch` client replaces the Typesense SDK (five calls, simpler types).

## Web

- TanStack Start 1.168 on Vite 8; production is served by `apps/web/server.mjs` (srvx + static assets).
- **One API path for SSR and browser:** the shared `api-client` gets an isomorphic fetcher. On the server it calls `handleApiRequest` in-process with the user's cookies (no loopback HTTP); in the browser it is plain `fetch`. Loaders prefetch with the shared `@dn/queries` definitions, dehydrated via `@tanstack/react-router-ssr-query`.
- The `/api/v1` router is framework-independent (`URLPattern`), mounted by a catch-all Start server route, and contract-tested without the web app.
- Narrative membership: only timeline links (`TEMPORAL_RELATIONS`: follows, branches_from, responds_to, corrects) join Stories into a Narrative. Chains of `related_to` links pulled unrelated Stories together (an IMF growth forecast ended up in a Middle East conflict Narrative via a meetings story), so loose links stay on Story pages only. `classify-relationship@5` also requires `related_to` to name one shared event.
- Narrative timeline: one line, one marker per Story, oldest first, with date and UTC time (most Stories in a Narrative land on the same day). How Stories connect is written as text ("Responds to …", "Follows …"); `layoutNarrative` (unit-tested) picks each Story's primary link to an earlier Story. A git-graph lane layout was tried twice and dropped both times: first it opened up to six lanes for eleven Stories (2f718c4); the rebuild with lane reuse (3e0d8e2) kept it to four, but long, busy Narratives were still hard to follow.
- Visual direction ("Signal × Index", from the Claude Design handoff, 10 Oct 2026): one font, Archivo Variable (weight and width axes) used through `type-*` role utilities; square, ruled and flat surfaces (only popovers have a shadow); signal orange is decoration only, never a button or text colour (`accent-text` for text). Bar and block colour means the Story's **desk** (politics, science, economy, culture, justice, conflict), tagged in the same summary call as regions, so every Story is coloured. A Narrative takes the desk of its latest Story and shows its title as the bar label. Colouring by Narrative was dropped: Narratives are rare (the model rightly rejects most link candidates), which left most bars grey. Stories summarised before desks existed stay neutral (slot 0) until `pnpm cli summaries:refresh --all` re-summarises them.
- Signature elements: the hour-cell **Source Trace** (24 cells, one mark per outlet in the hour it reported; filled = cited, ring = reported only) and the "Who reported it" **board**, whose numbers match the `[n]` markers in the summary.
- Citation numbers: the summarize prompt numbers sources in publishing order; `renumberCitations` rewrites the model's markers to cited-source order (unknown numbers are dropped) and the number is stored per `story_summary_source`, so markers and board always agree. Edited summaries keep the numbers.
- Summary detail (`summarize-story@9`): the same call that writes the one-paragraph summary also writes 2–3 paragraphs of background, each side's view and what comes next. Only the Story page shows them, below the lead; cards and the front page lead keep the short summary (`storyLeadSchema` omits `detail`). `recordGeneratedSummary` renumbers summary and detail in one pass, so `[n]` means the same source in both. Context anchors may sit in either. `pnpm cli summaries:refresh --all` re-summarises every published Story: the jobs carry `force: true`, which lets a generated summary be replaced on unchanged inputs (human edits still win).
- The front page is one request, `GET /api/v1/front` (stats, lead Story with its position in its Narrative, Developing narratives), so a mobile client can render it the same way.

## Playroom

- Playroom 1.4 builds with webpack. Tailwind v4 works through `postcss-loader` + `@tailwindcss/postcss`, scoped to our own `src` CSS (Playroom's internal CSS must not go through it).
- Tailwind cannot scan code typed into the Playroom editor, so `playroom/src/styles.css` keeps a small `@source inline()` safelist of layout utilities.
- Base UI popovers and tooltips work inside Playroom frames. Storybook was not needed.

## Configuration gotchas

- **Mobile connectivity is advisory for reads.** React Query's default `online` mode can pause a Story request before its fetch timeout even starts; calling `refetch()` while the native offline flag is stale just waits again. Mobile queries use `networkMode: 'always'` so initial loads and manual retries attempt the API with the existing JSON deadline and bounded retries. `refetchOnReconnect: true` is explicit because `always` otherwise disables it. Native connectivity is also sampled at startup and on foreground, with newer events taking precedence over pending snapshots; unknown connectivity is not treated as disconnected. Cached content stays visible on failed refreshes, and retries without cached data show the loading state.
- `NODE_EXTRA_CA_CERTS` is ignored when set through `--env-file` (Node reads it before). Use `INFERENCE_CA_CERT=/path/ca.pem` instead; the inference package registers it at runtime.
- `BETTER_AUTH_URL` must match the origin users load the app from, or sign-in fails the origin check.
- **Node 25+ no longer bundles corepack.** CI and the Dockerfile install it with `npm install -g corepack`; locally run the same once per Node version.
- **pnpm 12 in the image:** it downloads a native binary on first run and checks dependencies before every script. The Dockerfile pre-fetches the binary during the build (and gives the cache to the `node` user) and sets `pnpm_config_verify_deps_before_run=false`, since dependencies are frozen at build time. Note the `pnpm_config_` prefix; pnpm 12 ignores `npm_config_`.
- **Dependency policy:** every direct dependency is an exact version (`saveExact: true`), and pnpm only installs versions at least 7 days old (`minimumReleaseAge: 10080` minutes), including transitive ones. "Latest" therefore means the newest release older than a week. Passing an explicit range (`pnpm add foo@8`) still writes a range, so add without one or pin by hand. Upgrades: re-pin, then regenerate the lockfile so transitive packages also re-resolve under the rule.
- **Playroom uses Babel 8** (`@babel/core`, `preset-react`, `preset-typescript` pinned in `playroom/package.json`); all three must stay on the same major.
- **TypeScript 7** is the Go port: `tsc` hands off to the native `@typescript/typescript-<platform>` binary, so `pnpm typecheck` already uses it.
- Feeds are messy: entity-encoded links (BBC), tracking params (`maca`, `traffic_source`, `utm_*`), duplicate items per feed (France 24), zero-width characters. All handled in `rss.ts` / `url.ts` and covered by unit tests.

## Feature round 2 (passkeys, publishers, context, claims)

- **Passkeys:** `@better-auth/passkey`, table `auth_passkey`. `rpID` is the hostname of `BETTER_AUTH_URL` and `origin` is the URL itself, so passkeys created on one host don't work on another. Users add passkeys after a password sign-in on `/account`; login offers a button and WebAuthn autofill. Tested end-to-end with Chromium's virtual authenticator (`e2e/passkey.spec.ts`).
- **Publisher coverage** is computed at read time from `story_article` (published Stories, active links). "First to report" uses `coalesce(published_at, first_seen_at)`, so a feed with missing dates can look slower than it was. No pipeline or schema changes.
- **Enrichment after a summary version:** initial and forced summaries enqueue `relate_story`; ordinary assessed revisions retain their existing graph. Context waits for an authenticated Story-detail read. `pnpm cli enrich:all` explicitly re-queues relationships and context for existing data.
- **Context entries** (`context_entry`, `context_entry_version` (append-only), `story_context`):
  - Validation drops entries whose `anchorText` isn't verbatim in the summary or which cite observations outside the Story.
  - One interpretation per entry, so each explanation's evidence is exactly its own sources.
  - Entries are reused by `normalized_key` (slug of the title) without regeneration.
  - A new summary deletes old Story-context links before publication; after an edit, the next view regenerates them.
  - Prompt `explain-context@2` introduced skipping countries, major parties, household-name institutions, generic words and news outlets; the current prompt is `explain-context@5`.
- **Claims** (`claim`, `claim_mention`, `claim_evidence`). Generation stopped in November 2026: readers stopped showing claims in October (`4ff403d`), so every extraction was unseen inference. The tables and data stay for Compare Coverage (doc 009).
  - Validation keeps only mentions of the Story's active articles and evidence pointing at the Story's own primary sources; claims with no mention are dropped.
  - A new summary and re-extraction set `superseded_at` on earlier claims; nothing is edited in place.
  - Prompt `extract-claims@1` produced specific, attributable claims with sensible stances on the real model (e.g. Trump's "never heard of her" remark is *quoted*, the prize itself *asserted*); the current prompt is `extract-claims@3`.

## Feature round 3 (deployment, roles, sign-in)

- **Deployment:** `scripts/deploy.sh` wraps Compose and always passes `--env-file .env`. Without it, Compose looks for `.env` next to `compose.yaml` when substituting `${WEB_BIND}` and friends, and silently uses the defaults. `update` pulls, then re-runs the freshly pulled script. The web service binds to `WEB_BIND:WEB_PORT` (default `127.0.0.1:4000`); set `WEB_BIND` to the host's LAN address when the reverse proxy runs on another machine.
- **Admin role:** a `role` column on the user (`user` | `admin`) through better-auth `additionalFields`, not its admin plugin, which brings ban and impersonation endpoints we don't need. CLI-created accounts are admins unless `--role user`; Google accounts are users. Routes declare `adminOnly` in the API router; the web hides admin pages as a convenience only.
- **Google sign-in:** on only when `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` are set. `emailAndPassword.disableSignUp` doesn't cover social providers, so any Google account can sign up (as a plain `user`). Google accounts are not linked to existing password accounts.
- **Rate-limit IPs:** better-auth keys its limiter on the client IP. Behind Cloudflare set `AUTH_IP_HEADERS=cf-connecting-ip`, but only if the origin accepts traffic from Cloudflare alone; otherwise the header can be spoofed.
- **Tooltips:** our `Tooltip` replaces the HTML `title` attribute everywhere (styled, consistent delay). Tooltips carry extra detail only; anything essential is also visible or in an accessible label.
- **Source board:** the hero shows the latest 8 reports with a "See all" link; citation markers for older reports link to the article. The Source Trace and the board share hover state, so a mark and its row highlight together.

## Political lean

- **Story lean mix** is derived on read (`packages/server/src/lean.ts`): covering newsrooms grouped by the country their lean is relative to (assessment `country_context`, else the publisher's home country). Official sources and publishers with no country are left out. No table, nothing cached.
- **Thresholds** live in `packages/domain/src/lean.ts`: a bar needs 2 rated publishers; "one-sided" needs 3 rated and 75% on one side, with centre counted as rated but on neither side.
- **Ink only:** the bar follows the publisher page's `PositionScale` and uses no colour; darker means further from centre. Party colours would read as a judgement.
- **Reader country:** `user_preference.country`, else `CF-IPCountry` (forwarded by the SSR API bridge). Cloudflare's `XX` and `T1` count as unknown. The header is never stored.
- **Lean evidence import:** AllSides blocks automated fetches (403) and sends its CSV only on request; the Reuters Institute publishes outlet audience scores only as charts, with no licence statement. Hence a hand-checked file instead of a scraper. Evidence rows carry a structured `lean` and `country_context` for the form pre-fill; assessments still freeze only source, dimension, value and URL. Methodology is now `assessment@2`.


## Match quality evaluation

- **Answer key:** `fixtures/match-eval/set-1` holds 334 real articles from 7–13 Oct 2026 (Riyadh airport attacks, the Ukraine "energy ceasefire", Hurricane Simon, plus 100 random), grouped into 145 stories by `docs/story-granularity.md`. The grouping was model-drafted and accepted, with 10 manual moves.
- **Harness:** `pnpm cli match:eval --name set-1 --label <run>` replays matching with the production decision core and scores B-cubed precision (over-merging), recall (fragmentation) and F1. Results go to `fixtures/match-eval/results/`.

| Run | Prompt | Policy | F1 | Precision | Recall | Stories (145) |
| --- | --- | --- | --- | --- | --- | --- |
| baseline | match-story@5 | autoSame 0.93, llmMin 0.72, 3 candidates | 76.9% | 81.0% | 73.2% | 162 |
| anchored | match-story@5 | + stories shown by first 4 and newest 8 articles | 77.1% | 83.1% | 72.0% | 164 |
| v6-anchored | match-story@6 | + granularity rules in the prompt | 77.0% | 80.2% | 74.0% | 150 |
| **choose5-anchored** | choose-story@1 | **all candidates side by side, 5 candidates** | **84.0%** | 82.1% | 85.9% | 140 |
| choose5-anchored (fresh repeat) | choose-story@1 | same, model asked again | 82.9% | 81.5% | 84.3% | 143 |
| choose5-anchored, llmMin 0.76 | choose-story@1 | higher candidate threshold | 80.3% | 82.0% | 78.6% | — |
| cap600 (Nov 10) | choose-story@4 | descriptions cut to 600 characters in every prompt | 83.4% | 80.2% | 86.9% | 136 |

Baseline errors: the ceasefire announcement was split into 9 stories, and one 55-article story drifted across both Riyadh attacks, the closure and analysis pieces.

- **Where errors came from** (`errors:` in the report): in the baseline, 52 of 86 wrong placements were the model saying "same" to the wrong story, and only 16 were retrieval. Candidates were judged one at a time with the first "same" winning, so a similar but wrong story ranked first shut out the right one. Prompt wording alone (`@6`) didn't fix it.
- **Shipped:** `judging: 'choose'` (one call: which of up to 5 candidates, if any, is the same development), stories anchored on their first reports, and the first headline with no summary as the story's text. That's F1 ~77% → 83–84% across two runs, with 40% fewer model calls. The fresh repeat puts run-to-run noise at about 1 point. Fixture mode uses the same policy.
- **Description cap (shipped, Nov 2026):** a few feeds (Dawn) put whole articles in `<description>`; 4% of set-1's articles carried 42% of its text. Cutting descriptions to 600 characters in every prompt removed about 37% of article text, and F1 stayed within run-to-run noise (83.4%).
- **Not shipped:** the higher candidate threshold (worse). Top-2 ranking wasn't tried; with choose there's almost no "ranked too low" error left.
- **Remaining errors:** about 21 articles that should start a new story attach to one, and the Zaporizhzhia attack still mixes with Trump's remarks. The answer key is model-drafted; scores measure agreement with it.

## Story summary sheet (November 2026)

- The story page uses `StoryHero`, independently of the front-page `HeroStory`. On desktop the left summary spans the board and sidebar rows, so the sheet starts after the lead without waiting for the board. The lead has its own grid row and the board spans that row plus the next, so whichever is taller sets the height of the colour block. Citations jump to the report in Original reporting, expanding its group if needed. Below 1024px, the reporting board follows the complete summary and shows four reports.
- `summaryParagraphs` in `@dn/domain` splits the stored body and detail at blank lines, preserving citation markers and context anchors. One paragraph means no sheet. Both clients use the same paragraph helper and the seven states in `fixtures/story-hero.ts`.
- Continuation sheets use the precomputed `dn-desk-*-sheet` tints (10% light, 16% dark, except the hand-picked light Politics tint), shared with native `deskSheet`. Keep the supplied hex values rather than regenerating the mix. Web key utilities select the desk tint. Within the sheet, `dn-accent-text-on-sheet` colours citations and context terms; hero links retain their paired hero ink. Contrast tests cover body, provenance and links on every tint in both themes.
- `summaryUpdate.newReports` is returned only for active reports attached after the current summary version when a matching durable debounce or queued/running summary job exists. Old fingerprints and terminal jobs do not keep the notice visible. The story query polls every 15 seconds while this state or optional context is pending.
- Native uses static Archivo width/weight instances with distinct PostScript names (see `apps/mobile/assets/fonts/README.md`); retaining the variable source’s names causes an iOS registration collision. The story screen follows the system theme, including its continuation sheet, context and reporting sections. The desk fill extends into iOS overscroll inside the scroll view, below the fixed dark navigation bar.
