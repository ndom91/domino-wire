import { dayDateLabel } from '@dn/domain'
import { narrativeListResponseSchema, storyListResponseSchema } from '@dn/schemas'
import { expect, type Page, test } from '@playwright/test'
import { signIn } from './sign-in.ts'

async function expectNoHorizontalOverflow(page: Page) {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth > window.innerWidth + 1,
  )
  expect(overflow, 'page should not scroll horizontally').toBe(false)
}

test('unauthenticated visitors are sent to sign in', async ({ page }) => {
  await page.goto('/')
  await expect(page).toHaveURL(/\/login/)
  await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible()
})

test('contact information is public and linked in the footer', async ({ page }) => {
  await page.goto('/contact-us')
  await expect(page.getByRole('heading', { name: 'Contact us', level: 1 })).toBeVisible()
  await expect(page.getByRole('link', { name: 'domino-wire@ndo.dev' })).toHaveAttribute(
    'href',
    'mailto:domino-wire@ndo.dev',
  )
  await expect(
    page.getByRole('contentinfo').getByRole('link', { name: 'Contact us' }),
  ).toHaveAttribute('href', '/contact-us')
})

test('Local setup saves a city and shows only filled location badges', async ({ page }) => {
  await signIn(page)
  const preferences = await (await page.request.get('/api/v1/me/preferences')).json()
  let locality = { city: null as string | null, county: null as string | null, country: 'DE' }
  let saved = false
  await page.route('**/api/v1/local*', (route) =>
    route.fulfill({
      json: {
        locality,
        source: saved ? 'saved' : 'request',
        items: [],
        pageInfo: { nextCursor: null },
      },
    }),
  )
  await page.route('**/api/v1/me/preferences', (route) => {
    if (route.request().method() !== 'POST') return route.continue()
    locality = route.request().postDataJSON().locality
    saved = true
    return route.fulfill({ json: { ...preferences, locality } })
  })
  const sections = page.getByRole('button', { name: /^Sections/ })
  if (await sections.isVisible()) {
    await sections.click()
    await page.getByRole('menuitem', { name: 'Local' }).click()
  } else {
    await page
      .getByRole('navigation', { name: 'Primary' })
      .getByRole('link', { name: 'Local' })
      .click()
  }
  await expect(page.getByText('Based on your connection:')).toBeVisible()
  await page.getByLabel('City or town').fill('Berlin')
  await page.getByRole('link', { name: 'Choose country or local area' }).click()
  await expect(
    page.getByRole('alertdialog', { name: 'Discard your location changes?' }),
  ).toBeVisible()
  await page.getByRole('button', { name: 'Keep editing' }).click()
  await page.getByRole('button', { name: 'Save location' }).click()
  const badges = page.getByRole('list', { name: 'Your location' })
  await expect(badges.getByRole('listitem')).toHaveText(['Berlin', '›Germany'])
  await expect(page.getByRole('link', { name: 'Change location' })).toBeVisible()
  await expect(page.getByText('Set your location to see stories from where you live.')).toHaveCount(
    0,
  )
  await expectNoHorizontalOverflow(page)
})

// Base UI also copies each toast into a hidden role="alert" for screen readers; match the visible one.
function toast(page: Page, text: string) {
  return page.getByRole('region', { name: 'Notifications' }).getByText(text)
}

test('failed sign out leaves the reader signed in and allows retry', async ({ page }) => {
  await signIn(page)
  await page.route('**/api/auth/sign-out', (route) =>
    route.fulfill({ status: 500, json: { message: 'Sign out failed' } }),
  )
  await page.getByRole('button', { name: /Account menu for/ }).click()
  await page.getByRole('menuitem', { name: 'Sign out' }).click()
  await expect(toast(page, 'Couldn’t sign out.')).toBeVisible()
  await page.getByRole('button', { name: /Account menu for/ }).click()
  await expect(page.getByRole('menuitem', { name: 'Sign out' })).toBeEnabled()
})

test('account following actions report failed changes', async ({ page }) => {
  await signIn(page)
  for (const [endpoint, item] of [
    ['follows', { targetType: 'publisher', id: 'p1', slug: 'example', title: 'Example publisher' }],
    ['muted-publishers', { id: 'p2', slug: 'muted', name: 'Muted publisher' }],
    ['signals', { kind: 'topic', key: 'climate', label: 'Climate', weight: 1 }],
  ] as const) {
    await page.route(`**/api/v1/me/${endpoint}`, (route) =>
      route.request().method() === 'GET'
        ? route.fulfill({ json: { items: [item] } })
        : route.fulfill({ status: 500, json: { error: 'Failed' } }),
    )
  }
  await page.getByRole('button', { name: /Account menu for/ }).click()
  await page.getByRole('menuitem', { name: 'Account' }).click()
  await page.getByRole('tab', { name: 'Following' }).click()
  await page.getByRole('button', { name: 'Unfollow Example publisher' }).click()
  await expect(toast(page, 'Couldn’t unfollow Example publisher.')).toBeVisible()
  await page.getByRole('button', { name: 'Unmute Muted publisher' }).click()
  await expect(toast(page, 'Couldn’t unmute Muted publisher.')).toBeVisible()
  await page.getByRole('button', { name: 'Forget Climate' }).click()
  await expect(toast(page, 'Couldn’t update your feedback.')).toBeVisible()
})

test('account lists that fail to load say so and can be retried', async ({ page }) => {
  await signIn(page)
  let fail = true
  await page.route('**/api/v1/me/follows', (route) =>
    fail
      ? route.fulfill({ status: 500, json: { error: 'Failed' } })
      : route.fulfill({ json: { items: [] } }),
  )
  await page.getByRole('button', { name: /Account menu for/ }).click()
  await page.getByRole('menuitem', { name: 'Account' }).click()
  await page.getByRole('tab', { name: 'Following' }).click()
  const following = page.locator('#following')
  await expect(following.getByText('Your follows could not be loaded')).toBeVisible()
  await expect(following.getByText(/Nothing yet/)).toHaveCount(0)
  const retry = following.getByRole('button', { name: 'Try again' })
  // Enabled once the automatic retry has failed too.
  await expect(retry).toBeEnabled()
  fail = false
  await retry.click()
  await expect(following.getByText(/Nothing yet/)).toBeVisible()
})

test('concurrent unfollow failures each show a notification', async ({ page }) => {
  await signIn(page)
  let releaseFirst: (() => void) | undefined
  const firstResponse = new Promise<void>((resolve) => {
    releaseFirst = resolve
  })
  await page.route('**/api/v1/me/follows', async (route) => {
    if (route.request().method() === 'GET') {
      await route.fulfill({
        json: {
          items: [
            { targetType: 'publisher', id: 'p1', slug: 'first', title: 'First publisher' },
            { targetType: 'publisher', id: 'p2', slug: 'second', title: 'Second publisher' },
          ],
        },
      })
      return
    }
    if (route.request().postDataJSON().targetId === 'p1') await firstResponse
    await route.fulfill({ status: 500, json: { error: 'Failed' } })
  })
  await page.getByRole('button', { name: /Account menu for/ }).click()
  await page.getByRole('menuitem', { name: 'Account' }).click()
  await page.getByRole('tab', { name: 'Following' }).click()
  await page.getByRole('button', { name: 'Unfollow First publisher' }).click()
  await page.getByRole('button', { name: 'Unfollow Second publisher' }).click()
  await expect(toast(page, 'Couldn’t unfollow Second publisher.')).toBeVisible()
  releaseFirst?.()
  await expect(toast(page, 'Couldn’t unfollow First publisher.')).toBeVisible()
  await expect(page.locator('.dn-toast')).toHaveCount(2)
})

test('audio briefing plays both recordings in full and shows the transcript', async ({ page }) => {
  await signIn(page)
  const endpoint = '**/api/v1/briefing/audio-prototype?chunks=1'
  const resumed = page.waitForResponse(endpoint)
  await page.goto('/briefing')
  await resumed
  const panel = page.locator('section[aria-labelledby="audio-briefing-title"]')
  const prepare = panel.getByRole('button', { name: 'Prepare audio briefing' })
  await expect(prepare).toBeEnabled()
  let respond: (() => void) | undefined
  const wait = new Promise<void>((resolve) => {
    respond = resolve
  })
  const wav = Buffer.alloc(44 + 48000)
  wav.write('RIFF', 0)
  wav.writeUInt32LE(wav.length - 8, 4)
  wav.write('WAVEfmt ', 8)
  wav.writeUInt32LE(16, 16)
  wav.writeUInt16LE(1, 20)
  wav.writeUInt16LE(1, 22)
  wav.writeUInt32LE(24000, 24)
  wav.writeUInt32LE(48000, 28)
  wav.writeUInt16LE(2, 32)
  wav.writeUInt16LE(16, 34)
  wav.write('data', 36)
  wav.writeUInt32LE(48000, 40)
  await page.route(endpoint, async (route) => {
    await wait
    await route.fulfill({
      contentType: 'application/x-ndjson',
      body: [
        { type: 'selected', stories: [{ title: 'A test story', slug: 'test-story' }] },
        { type: 'stage', stage: 'writing' },
        { type: 'stage', stage: 'recording' },
        ...[0, 1].map((index) => ({
          type: 'audio',
          index,
          audio: wav.toString('base64'),
          contentType: 'audio/wav',
        })),
        {
          type: 'result',
          contentType: 'audio/wav',
          transcript: 'Hello from your briefing.',
          stories: [{ title: 'A test story', slug: 'test-story' }],
        },
      ]
        .map((event) => `${JSON.stringify(event)}\n`)
        .join(''),
    })
  })
  await prepare.click()
  await expect(panel.getByText('Choosing stories…', { exact: false })).toBeVisible()
  await expect(panel.getByRole('button', { name: 'Cancel preparation' })).toBeVisible()
  respond?.()
  await expect(panel.getByRole('button', { name: /^Transcript/ })).toHaveAttribute(
    'aria-expanded',
    'false',
  )
  await expect(panel.getByText('Hello from your briefing.')).toBeHidden()
  await panel.getByRole('button', { name: /^Transcript/ }).click()
  await expect(panel.getByText('Hello from your briefing.')).toBeVisible()
  await expect(panel.getByRole('link', { name: 'A test story' })).toBeVisible()
  await expect(panel.getByRole('button', { name: 'Play briefing' })).toBeVisible()
  await expect(panel.getByRole('slider', { name: 'Seek audio briefing' })).toBeVisible()
  await expect(panel.getByRole('slider', { name: 'Seek audio briefing' })).toBeEnabled()
  await panel.getByRole('slider', { name: 'Seek audio briefing' }).focus()
  await page.keyboard.press('End')
  await expect(panel.getByRole('slider', { name: 'Seek audio briefing' })).toHaveValue('2')
  await page.keyboard.press('Home')
  await expect(panel.getByRole('slider', { name: 'Seek audio briefing' })).toHaveValue('0')
  const audio = panel.locator('audio')
  const finished = await audio.evaluateHandle((player: HTMLAudioElement) => {
    const ends: number[] = []
    player.addEventListener('ended', () => ends.push(player.currentTime))
    return ends
  })
  await panel.getByRole('button', { name: 'Play briefing' }).click()
  await expect(panel.getByRole('button', { name: 'Pause briefing' })).toBeVisible()
  await panel.getByRole('button', { name: /Playback speed/ }).click()
  await expect(panel.getByRole('button', { name: /Playback speed 1.25/ })).toBeVisible()
  await panel.getByRole('button', { name: /^Transcript/ }).click()
  await expect(panel.getByText('Hello from your briefing.')).toBeHidden()
  await expect(panel.getByRole('button', { name: /Playback speed 1.25/ })).toBeVisible()
  await expectNoHorizontalOverflow(page)
  await expect.poll(() => finished.jsonValue()).toEqual([1, 1])
  // Replacing a finished recording asks first.
  await panel.getByRole('button', { name: 'Prepare a new briefing' }).click()
  const confirm = page.getByRole('alertdialog', { name: 'Replace this briefing?' })
  await confirm.getByRole('button', { name: 'Keep this one' }).click()
  await expect(confirm).toBeHidden()
  await expect(panel.getByRole('slider', { name: 'Seek audio briefing' })).toBeVisible()
})

test('about and legal pages are public and linked from login and the footer', async ({ page }) => {
  for (const [path, title] of [
    ['/about', 'About Domino'],
    ['/privacy', 'Privacy policy'],
    ['/terms', 'Terms of service'],
    ['/imprint', 'Imprint'],
  ] as const) {
    await page.goto(path)
    await expect(page).toHaveURL(new RegExp(`${path}$`))
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(title)
    await expect(page.locator('h1')).toHaveCount(1)
    await expectNoHorizontalOverflow(page)
  }
  // Signed-out footer: legal links and a way to sign in.
  await page
    .getByRole('navigation', { name: 'Legal' })
    .getByRole('link', { name: 'Privacy' })
    .click()
  await expect(page).toHaveURL(/\/privacy$/)
  await page
    .getByRole('navigation', { name: 'Footer' })
    .getByRole('link', { name: 'Sign in' })
    .click()
  await expect(page).toHaveURL(/\/login/)
  await page
    .getByRole('navigation', { name: 'Legal' })
    .getByRole('link', { name: 'Imprint' })
    .click()
  await expect(page).toHaveURL(/\/imprint$/)
})

test('story changes show a timeline with expandable updates and versions', async ({ page }) => {
  await page.route('**/api/v1/stories/*/updates', async (route) => {
    await route.fulfill({
      json: {
        items: Array.from({ length: 6 }, (_, index) => ({
          id: `update-${index}`,
          storyId: 'story-test',
          kind:
            index === 0 ? 'summary_revision' : index === 2 ? 'official_response' : 'new_reporting',
          description: `Timeline update ${index + 1}`,
          origin: 'system',
          createdAt: index < 3 ? '2026-10-26T18:35:00.000Z' : '2026-10-25T18:35:00.000Z',
          relatedStory: null,
          summaryDiff:
            index === 0 ? { previous: 'Earlier summary', current: 'Current summary' } : null,
          sources:
            index <= 1
              ? [
                  {
                    type: 'article',
                    title: 'A report',
                    description: null,
                    url: 'https://example.com/report',
                    publisher: {
                      id: 'publisher-test',
                      slug: 'test',
                      name: 'Test Publisher',
                      domain: 'example.com',
                    },
                  },
                  ...(index === 1
                    ? [
                        {
                          type: 'article',
                          title: 'Another report',
                          description: null,
                          url: 'https://example.com/other',
                          publisher: {
                            id: 'publisher-other',
                            slug: 'other',
                            name: 'Other Publisher',
                            domain: 'example.com',
                          },
                        },
                      ]
                    : []),
                ]
              : [],
        })),
      },
    })
  })
  await signIn(page)
  await page.locator('main article h3 a').first().click()
  const changes = page.locator('section[aria-labelledby="updates-heading"]')
  await expect(changes.getByRole('heading', { name: 'What changed' })).toBeVisible()
  await expect(changes.getByRole('listitem')).toHaveCount(5)
  await expect(changes.getByText('18:35').first()).toBeVisible()
  const dayBands = changes.getByRole('heading', { level: 3 })
  await expect(dayBands).toHaveCount(2)
  await expect(dayBands.nth(0).locator('time[datetime="2026-10-26"]')).toHaveText(
    dayDateLabel('2026-10-26T18:35:00.000Z'),
  )
  await expect(dayBands.nth(0)).toContainText('UTC')
  await expect(dayBands.nth(1).locator('time[datetime="2026-10-25"]')).toHaveText(
    dayDateLabel('2026-10-25T18:35:00.000Z'),
  )
  await expect(dayBands.nth(1)).toContainText('UTC')
  await expect(changes.getByText('+2 sources')).toBeVisible()
  const reporting = changes.getByRole('listitem').nth(1)
  await expect(reporting.getByRole('link', { name: 'Other Publisher' })).toHaveAttribute(
    'href',
    'https://example.com/other',
  )
  await expect(reporting).not.toContainText(',')
  await expect(reporting.getByRole('link', { name: 'Test Publisher' })).toHaveCSS(
    'text-decoration-line',
    'none',
  )
  await expect(reporting.getByRole('link', { name: 'Test Publisher' })).toHaveCSS(
    'white-space',
    'nowrap',
  )
  await expect(changes.getByRole('link', { name: 'Test Publisher' }).first()).toHaveAttribute(
    'href',
    'https://example.com/report',
  )
  await expect(changes.getByText('Timeline update 2')).toHaveCount(0)
  await expect(changes.getByText('Official response')).toBeVisible()
  await expect(changes.getByText('Timeline update 3')).toBeVisible()
  const revision = changes.getByRole('listitem').first()
  const toggle = revision.getByRole('button', { name: 'Compare versions' })
  const publisher = revision.getByRole('link', { name: 'Test Publisher' })
  const positionBefore = await toggle.boundingBox()
  const publisherBefore = await publisher.boundingBox()
  await toggle.focus()
  await page.keyboard.press('Enter')
  await expect(changes.getByText('Earlier summary')).toBeVisible()
  const positionAfter = await revision
    .getByRole('button', { name: 'Hide comparison' })
    .boundingBox()
  const publisherAfter = await publisher.boundingBox()
  expect(positionAfter?.x).toBeCloseTo(positionBefore?.x ?? 0, 0)
  expect((positionAfter?.y ?? 0) - (publisherAfter?.y ?? 0)).toBeCloseTo(
    (positionBefore?.y ?? 0) - (publisherBefore?.y ?? 0),
    0,
  )
  await expect(revision.getByRole('button', { name: 'Hide comparison' })).toHaveAttribute(
    'aria-expanded',
    'true',
  )
  await page.keyboard.press('Enter')
  await expect(revision.getByRole('button', { name: 'Compare versions' })).toHaveAttribute(
    'aria-expanded',
    'false',
  )
  await expect(changes.getByText('Earlier summary')).toBeHidden()
  await changes.getByRole('button', { name: 'View all 6 changes' }).click()
  await expect(changes.getByRole('listitem')).toHaveCount(6)
  await changes.getByRole('button', { name: 'Show fewer changes' }).click()
  await expect(changes.getByRole('listitem')).toHaveCount(5)
  await expectNoHorizontalOverflow(page)
})

test('original reporting groups reports and reveals cited reports', async ({ page }) => {
  await signIn(page)
  await page.route('**/api/v1/stories/*', async (route) => {
    if (new URL(route.request().url()).pathname.split('/').length !== 5) return route.continue()
    const response = await route.fetch()
    const story = await response.json()
    const source = story.sources[0]
    if (!source) return route.fulfill({ response })
    story.sources = Array.from({ length: 6 }, (_, index) => ({
      ...source,
      articleId: `report-test-${index}`,
      title: `Test report ${index + 1}`,
      citedInSummary: index === 5,
      citation: index === 5 ? 1 : null,
      official: false,
    }))
    story.leanMix = [
      {
        country: 'US',
        publishers: [{ publisher: source.publisher, lean: 'centre_left', estimated: false }],
        oneSided: null,
      },
    ]
    await route.fulfill({ response, json: story })
  })
  await page.locator('main article h3 a').first().click()
  const reporting = page.locator('section[aria-labelledby="sources-heading"]')
  const group = reporting.locator('section[aria-labelledby="report-group-centre_left"]')
  await expect(group.getByText('Test report 1')).toBeVisible()
  await expect(group.getByText('Test report 3')).toHaveCount(0)
  await group.getByRole('button', { name: 'Show 4 more reports' }).click()
  await expect(group.getByText('Test report 6')).toBeVisible()
  await group.getByRole('button', { name: 'Show fewer reports' }).click()
  await expect(reporting.getByText('Test report 6')).toHaveCount(0)
  // A citation in the summary leads to its report, even when the group is collapsed.
  await page
    .locator('[data-summary-lead]')
    .getByRole('link', { name: /^Source 1:/ })
    .first()
    .click()
  await expect(reporting.getByText('Test report 6')).toBeInViewport()
  await reporting.getByRole('button', { name: 'By time' }).click()
  await expect(reporting.getByRole('button', { name: 'By time' })).toHaveAttribute(
    'aria-pressed',
    'true',
  )
  await expect(reporting.getByText('Test report 6')).toBeVisible()
  await expectNoHorizontalOverflow(page)
})

test('story share menu copies, emails and opens system sharing', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text: string) => sessionStorage.setItem('copied-story-url', text),
      },
    })
    Object.defineProperty(navigator, 'share', {
      configurable: true,
      value: async (data: ShareData) => sessionStorage.setItem('shared-story-url', data.url ?? ''),
    })
  })
  await signIn(page)
  await page.locator('main article h3 a').first().click()
  const hero = page.locator('[data-story-hero]')
  const share = hero.getByRole('button', { name: 'Share' })
  await expect(share).toBeVisible()
  // The Share button inverts the desk colours of the bar it sits on.
  const colors = (el: Element) => ({
    background: getComputedStyle(el).backgroundColor,
    color: getComputedStyle(el).color,
  })
  const bar = await hero.locator('.key-fill').first().evaluate(colors)
  expect(await share.evaluate(colors)).toEqual({ background: bar.color, color: bar.background })
  await share.click()
  const email = page.getByRole('menuitem', { name: 'Email' })
  await expect(email).toHaveAttribute('href', /mailto:.*subject=.*body=/)
  await page.getByRole('menuitem', { name: 'Copy link' }).click()
  await expect(page.getByText('Link copied.')).toBeVisible()
  const url = new URL(page.url()).origin + new URL(page.url()).pathname
  expect(await page.evaluate(() => sessionStorage.getItem('copied-story-url'))).toBe(url)
  await expect(page.getByText('Link copied.')).toBeHidden({ timeout: 5000 })
  await share.click()
  await page.getByRole('menuitem', { name: 'More options…' }).click()
  expect(await page.evaluate(() => sessionStorage.getItem('shared-story-url'))).toBe(url)
  await expect(page.getByRole('menuitem', { name: 'Copy link' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(share).toBeFocused()
})

test('feed → story → narrative → search', async ({ page }) => {
  await signIn(page)

  // Signed in, the footer keeps the legal links.
  await expect(
    page.getByRole('navigation', { name: 'Legal' }).getByRole('link', { name: 'Terms' }),
  ).toBeVisible()

  // Feed
  const firstStory = page.locator('main article h3 a').first()
  await expect(firstStory).toBeVisible()
  await expectNoHorizontalOverflow(page)

  // Story: summary, coverage and original reporting with outbound links
  await firstStory.click()
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text: string) => sessionStorage.setItem('copied-story-url', text),
      },
    })
  })
  await page.getByRole('button', { name: 'Share' }).click()
  await expect(page.getByRole('menuitem', { name: 'Email' })).toHaveAttribute('href', /^mailto:/)
  await page.getByRole('menuitem', { name: 'Copy link' }).click()
  await expect(page.getByText('Link copied.')).toBeVisible()
  expect(await page.evaluate(() => sessionStorage.getItem('copied-story-url'))).toBe(
    new URL(page.url()).origin + new URL(page.url()).pathname,
  )
  await expect(page.getByRole('heading', { name: 'Original reporting' })).toBeVisible()
  await expect(
    page.locator('section[aria-labelledby="sources-heading"] a[target="_blank"]').first(),
  ).toBeVisible()
  // The longer summary below the lead: at least two paragraphs.
  await expect(page.locator('[data-summary-detail] p').nth(1)).toBeVisible()
  // Context popovers: open the first one found among the first few stories.
  const term = page.locator('[data-summary-lead] [role="button"][data-context-term]')
  for (let i = 0; i < 6 && (await term.count()) === 0; i++) {
    await page.goto('/')
    await page
      .locator('main article h3 a')
      .nth(i + 1)
      .click()
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
  }
  await expect(term.first()).toBeVisible()
  await term.first().click()
  await expect(page.getByText(/^Based on/).first()).toBeVisible()
  await page.keyboard.press('Escape')
  // Political lean of the covering publishers (a bar, or a note that too few are rated).
  await expect(page.getByRole('heading', { name: 'Political lean' })).toBeVisible()
  await expectNoHorizontalOverflow(page)

  // Blindspot: the one-sided section shows even with reading history off.
  await page.goto('/blindspot')
  await expect(page.getByRole('heading', { name: /Covered mostly by one side/ })).toBeVisible()
  await expectNoHorizontalOverflow(page)

  // Local links to its explicit city/county/country setup in Account preferences.
  await page.goto('/local')
  await expect(page.getByRole('heading', { level: 1, name: 'Local' })).toBeVisible()
  await page.getByRole('link', { name: /Change location|Choose country or local area/ }).click()
  await expect(page).toHaveURL(/\/account\?tab=preferences#local-stories$/)
  await expect(page.getByRole('form', { name: 'Local news location' })).toBeVisible()
  await expectNoHorizontalOverflow(page)

  // The index only lists narratives with 4+ published stories; fixtures may only make smaller ones.
  const narrativesResponse = await page.request.get('/api/v1/narratives')
  expect(narrativesResponse.ok()).toBe(true)
  const narratives = narrativeListResponseSchema.parse(await narrativesResponse.json())
  await page.goto('/narratives')
  await expect(page.getByRole('heading', { level: 1, name: 'Narratives' })).toBeVisible()
  await expect(page.locator('main li a[href^="/narratives/"]')).toHaveCount(narratives.items.length)
  if (narratives.items.length === 0) {
    await expect(page.getByText('No narratives yet', { exact: true })).toBeVisible()
  }
  await expectNoHorizontalOverflow(page)

  // Smaller narratives remain reachable from their stories. Exercise that real reader path
  // without depending on the fixture matcher producing a narrative large enough for the index.
  const storiesResponse = await page.request.get('/api/v1/stories?limit=100')
  expect(storiesResponse.ok()).toBe(true)
  const stories = storyListResponseSchema.parse(await storiesResponse.json())
  const storyInNarrative = stories.items.find((story) => story.narratives.length > 0)
  if (!storyInNarrative) throw new Error('fixtures need a published story in a narrative')
  await page.goto(`/stories/${storyInNarrative.slug}`)
  const narrative = page.locator('section[aria-labelledby="development-heading"] a').first()
  await expect(narrative).toBeVisible()
  await narrative.click()
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
  const timeline = page.locator('main ol[aria-label*="newest first"]')
  const nodes = timeline.locator('h3 a')
  await expect(nodes.first()).toBeVisible()
  const dates = await timeline
    .locator('time')
    .evaluateAll((times) => times.map((time) => Date.parse(time.getAttribute('datetime') ?? '')))
  expect(dates.length).toBeGreaterThan(1)
  expect(dates.every((date, index) => index === 0 || (dates[index - 1] ?? NaN) >= date)).toBe(true)
  await expectNoHorizontalOverflow(page)
  await nodes.first().click()
  await expect(page).toHaveURL(/\/stories\//)

  // Publisher coverage
  await page.goto('/publishers')
  await expectNoHorizontalOverflow(page)
  await page.locator('main a[href^="/publishers/"]').first().click()
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible()

  // Search (hybrid or keyword fallback)
  await page.goto('/search?q=nobel')
  await expect(page.getByText(/results ·/)).toBeVisible()
  await expect(page.locator('main a[href^="/stories/"]').first()).toBeVisible()
  await expectNoHorizontalOverflow(page)
})

test('pipeline page lists failed jobs, or says there are none', async ({ page }) => {
  await signIn(page)
  await page.goto('/pipeline?section=health')
  await expect(page.getByRole('heading', { name: 'Failed jobs' })).toBeVisible()
  const failed = page.locator('#failed-jobs li > details')
  // The list loads after the page: wait for rows or the empty state before deciding.
  await expect(failed.first().or(page.getByText(/No failed jobs/))).toBeVisible()
  if ((await failed.count()) > 0) {
    await failed.first().locator(':scope > summary').click()
    await expect(failed.first().getByRole('button', { name: 'Retry job' })).toBeVisible()
  } else {
    await expect(page.getByText(/No failed jobs/)).toBeVisible()
  }
  await expectNoHorizontalOverflow(page)
})

test('keyboard users can reach main navigation', async ({ page }) => {
  await signIn(page)
  await page.goto('/', { waitUntil: 'networkidle' })
  await page.keyboard.press('Tab')
  await expect(page.getByRole('link', { name: 'Skip to content' })).toBeFocused()
})

test('choosing a filter keeps keyboard focus on it, and follows back and forward', async ({
  page,
}) => {
  await signIn(page)
  for (const [path, name, param] of [
    ['/search?q=nobel', 'Region', 'region'],
    ['/publishers', 'Filter by political lean', 'lean'],
  ] as const) {
    await page.goto(path, { waitUntil: 'networkidle' })
    const select = page.getByRole('combobox', { name })
    const before = await select.textContent()
    await select.focus()
    await page.keyboard.press('Enter')
    // A key pressed while the list is still opening can be dropped, so press until it moves.
    const highlighted = page.locator('[role="option"][data-highlighted]')
    await expect(async () => {
      await page.keyboard.press('ArrowDown')
      expect(await highlighted.textContent({ timeout: 500 })).not.toBe(before)
    }).toPass()
    await page.keyboard.press('Enter')
    await expect(page).toHaveURL(new RegExp(`[?&]${param}=`))
    await expect(select).toBeFocused()
    await expect(select).not.toHaveText(before ?? '')
    // Only Search adds a history entry per filter.
    if (param === 'region') {
      await page.goBack()
      await expect(select).toHaveText(before ?? '')
    }
  }
})

test('quick preference picks all show and save, and a failed one is undone', async ({ page }) => {
  await signIn(page)
  const saved = await (await page.request.get('/api/v1/me/preferences')).json()
  let regions: string[] = []
  let fail = false
  await page.route('**/api/v1/me/preferences', async (route) => {
    if (route.request().method() === 'POST') {
      await new Promise((resolve) => setTimeout(resolve, 300))
      if (fail) return route.fulfill({ status: 500, json: { error: 'Failed' } })
      regions = route.request().postDataJSON().regions
    }
    await route.fulfill({ json: { ...saved, regions } })
  })
  // Client-side navigation, so the page reads the mocked preferences.
  await page.goto('/about')
  await page.getByRole('button', { name: /Account menu for/ }).click()
  await page.getByRole('menuitem', { name: 'Account' }).click()
  const chip = (name: string) => page.getByRole('button', { name, exact: true })
  await expect(chip('Africa')).toBeEnabled()
  for (const name of ['Africa', 'Oceania', 'Europe']) {
    await chip(name).click()
    await expect(chip(name)).toHaveAttribute('aria-pressed', 'true')
  }
  await expect(chip('Europe')).toBeFocused()
  await expect.poll(() => regions).toEqual(['africa', 'oceania', 'europe'])
  for (const name of ['Africa', 'Oceania', 'Europe'])
    await expect(chip(name)).toHaveAttribute('aria-pressed', 'true')

  fail = true
  await chip('Global').click()
  await expect(chip('Global')).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByText('Your last pick was not saved')).toBeVisible()
  await expect(chip('Global')).toHaveAttribute('aria-pressed', 'false')
})

test('a failed "Show more" keeps the list and can be retried', async ({ page }) => {
  await signIn(page)
  const { items } = storyListResponseSchema.parse(
    await (await page.request.get('/api/v1/stories?limit=4')).json(),
  )
  let calls = 0
  await page.route('**/api/v1/local*', (route) => {
    calls++
    // The first page loads, the second fails with its automatic retry, then works.
    if (calls === 2 || calls === 3)
      return route.fulfill({ status: 500, json: { error: { code: 'x', message: 'Failed' } } })
    return route.fulfill({
      json: {
        locality: { city: 'Berlin', county: null, country: 'DE' },
        source: 'saved',
        items: items.map((story) => ({ story, scope: 'country' })),
        pageInfo: { nextCursor: calls === 1 ? 'next' : null },
      },
    })
  })
  await page.goto('/about')
  await page
    .getByRole('navigation', { name: 'Footer' })
    .getByRole('link', { name: 'Local' })
    .click()
  const stories = page.locator('main article')
  await expect(stories).toHaveCount(items.length)
  await page.getByRole('button', { name: 'Show more local stories' }).click()
  await expect(page.getByText('More stories could not be loaded')).toBeVisible()
  await expect(stories).toHaveCount(items.length)
  await page.getByRole('button', { name: 'Try again' }).click()
  await expect(page.getByText('More stories could not be loaded')).toHaveCount(0)
})

test('the story lead stays inside its colour block', async ({ page }) => {
  await signIn(page)
  const { items } = storyListResponseSchema.parse(
    await (await page.request.get('/api/v1/stories?limit=5')).json(),
  )
  for (const story of items) {
    await page.goto(`/stories/${story.slug}`)
    const lead = page.locator('[data-summary-lead]')
    await expect(lead).toBeVisible()
    const room = await lead.evaluate((el) => {
      const block = el.parentElement as HTMLElement
      const colour = document.querySelector('[data-story-hero] > div') as HTMLElement
      // The full-width colour only shows on desktop; on mobile the lead's own block is the colour.
      const box = colour.offsetHeight > 0 ? colour : block
      return box.getBoundingClientRect().bottom - el.getBoundingClientRect().bottom
    })
    expect(room, story.slug).toBeGreaterThanOrEqual(39)
  }
})
