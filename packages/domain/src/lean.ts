import {
  type LeanSide,
  PUBLISHER_LEANS,
  type PublisherLean,
  type StoryLean,
  type StorySource,
} from '@dn/schemas'

// A Story counts as one-sided in a country when at least this many of its publishers there
// are rated, and at least this share of the rated ones sit on one side.
export const ONE_SIDED_MIN_RATED = 3
export const ONE_SIDED_SHARE = 0.75

// Below this many rated publishers a country's mix is too thin to show.
export const LEAN_MIX_MIN_RATED = 2

export function leanSide(lean: PublisherLean | null): LeanSide | null {
  if (lean === 'left' || lean === 'centre_left') return 'left'
  if (lean === 'right' || lean === 'centre_right') return 'right'
  return null
}

/** The side that dominates a country's rated coverage, or null. Centre counts as rated. */
export function oneSidedCoverage(leans: (PublisherLean | null)[]): LeanSide | null {
  const rated = leans.filter((l) => l !== null)
  if (rated.length < ONE_SIDED_MIN_RATED) return null
  for (const side of ['left', 'right'] as const) {
    const count = rated.filter((l) => leanSide(l) === side).length
    if (count / rated.length >= ONE_SIDED_SHARE) return side
  }
  return null
}

/**
 * A Story's covering publishers from every country on one shared scale, or null with none.
 * Estimates appear in the mix but never make it one-sided.
 */
export function combinedStoryLean(mix: StoryLean[]): StoryLean | null {
  if (mix.length === 0) return null
  const publishers = mix.flatMap((entry) => entry.publishers)
  return {
    country: 'global',
    publishers,
    oneSided: oneSidedCoverage(publishers.filter((p) => !p.estimated).map((p) => p.lean)),
  }
}

export type ReportingGroup = PublisherLean | 'unrated'
// Left to right on the scale; unrated publishers and official sources come last.
const REPORTING_GROUPS: readonly ReportingGroup[] = [...PUBLISHER_LEANS, 'unrated']

/**
 * A Story's reports oldest first, and the same reports grouped by their publisher's lean.
 * Official sources count as unrated, since lean describes newsrooms. A group's `publishers`
 * counts publishers, not reports: one publisher can file several.
 */
export function groupReporting(sources: StorySource[], leanMix: StoryLean[]) {
  const ratings = new Map(
    leanMix.flatMap((mix) =>
      mix.publishers.map((rating) => [rating.publisher.id, rating] as const),
    ),
  )
  const ordered = [...sources].sort((a, b) =>
    (a.publishedAt ?? a.observedAt).localeCompare(b.publishedAt ?? b.observedAt),
  )
  const groups = REPORTING_GROUPS.map((group) => {
    const items = ordered.filter(
      (source) =>
        (source.official ? 'unrated' : (ratings.get(source.publisher.id)?.lean ?? 'unrated')) ===
        group,
    )
    return { group, items, publishers: new Set(items.map((source) => source.publisher.id)).size }
  })
  return { ordered, ratings, groups }
}

/** A plausible ISO 3166-1 alpha-2 code from a header, or null. */
export function countryFromHeader(value: string | null | undefined): string | null {
  const code = value?.trim().toUpperCase() ?? ''
  // Cloudflare sends XX for unknown and T1 for Tor.
  return /^[A-Z]{2}$/.test(code) && code !== 'XX' && code !== 'T1' ? code : null
}

// Built on first use: React Native's Hermes may lack Intl.DisplayNames, and creating it at
// import time would break every importer of @dn/domain there.
let countryNames: Intl.DisplayNames | null | undefined

// Hermes has no Intl.DisplayNames, so the apps would show bare codes. English names for every
// country in COUNTRY_REGION, matching what Intl returns on the web.
export const FALLBACK_COUNTRY_NAMES: Record<string, string> = {
  AE: 'United Arab Emirates',
  AR: 'Argentina',
  AT: 'Austria',
  AU: 'Australia',
  BA: 'Bosnia & Herzegovina',
  BD: 'Bangladesh',
  BE: 'Belgium',
  BR: 'Brazil',
  CA: 'Canada',
  CH: 'Switzerland',
  CL: 'Chile',
  CN: 'China',
  CO: 'Colombia',
  CZ: 'Czechia',
  DE: 'Germany',
  DK: 'Denmark',
  EE: 'Estonia',
  EG: 'Egypt',
  ES: 'Spain',
  FI: 'Finland',
  FR: 'France',
  GB: 'United Kingdom',
  GH: 'Ghana',
  GR: 'Greece',
  HK: 'Hong Kong SAR China',
  HU: 'Hungary',
  ID: 'Indonesia',
  IE: 'Ireland',
  IL: 'Israel',
  IN: 'India',
  IT: 'Italy',
  JP: 'Japan',
  KE: 'Kenya',
  KR: 'South Korea',
  KZ: 'Kazakhstan',
  LB: 'Lebanon',
  LK: 'Sri Lanka',
  LT: 'Lithuania',
  LV: 'Latvia',
  MX: 'Mexico',
  MY: 'Malaysia',
  NG: 'Nigeria',
  NL: 'Netherlands',
  NO: 'Norway',
  NP: 'Nepal',
  NZ: 'New Zealand',
  PE: 'Peru',
  PH: 'Philippines',
  PK: 'Pakistan',
  PL: 'Poland',
  PT: 'Portugal',
  QA: 'Qatar',
  RO: 'Romania',
  RS: 'Serbia',
  SA: 'Saudi Arabia',
  SE: 'Sweden',
  SG: 'Singapore',
  TH: 'Thailand',
  TR: 'Türkiye',
  TW: 'Taiwan',
  UA: 'Ukraine',
  US: 'United States',
  UZ: 'Uzbekistan',
  VN: 'Vietnam',
  ZA: 'South Africa',
}

/** "United Kingdom" for "GB"; the code itself if neither Intl nor the fallback list knows it. */
export function countryName(code: string): string {
  if (countryNames === undefined) {
    countryNames =
      typeof Intl.DisplayNames === 'function'
        ? new Intl.DisplayNames(['en'], { type: 'region' })
        : null
  }
  try {
    return countryNames?.of(code) ?? FALLBACK_COUNTRY_NAMES[code] ?? code
  } catch {
    return FALLBACK_COUNTRY_NAMES[code] ?? code
  }
}

const COUNTRIES_WITH_ARTICLE = new Set(['AE', 'BS', 'CD', 'CF', 'DO', 'GB', 'GM', 'NL', 'PH', 'US'])

/** The country's name as it reads inside a sentence: "in the United States", "in Germany". */
export function countryInSentence(code: string): string {
  return COUNTRIES_WITH_ARTICLE.has(code) ? `the ${countryName(code)}` : countryName(code)
}

let languageNames: Intl.DisplayNames | null | undefined

/** "English" for "en"; the code itself if Intl doesn't know it. */
export function languageName(code: string): string {
  if (languageNames === undefined) {
    languageNames =
      typeof Intl.DisplayNames === 'function'
        ? new Intl.DisplayNames(['en'], { type: 'language' })
        : null
  }
  try {
    return languageNames?.of(code) ?? code
  } catch {
    return code
  }
}
