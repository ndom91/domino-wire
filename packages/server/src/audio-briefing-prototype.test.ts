import { createLocalGeneration } from '@dn/inference'
import { afterEach, describe, expect, it, vi } from 'vitest'

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

describe('audio briefing styles', () => {
  it.each(['professional', 'radio'] as const)(
    'uses the %s instructions with factual safeguards',
    async (style) => {
      const fetcher = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValue(Response.json({ choices: [{ message: { content: 'A script.' } }] }))
      const generation = createLocalGeneration({
        baseUrl: 'http://inference/v1',
        generationModel: 'gemma',
        embeddingModel: 'embedding',
      })
      const result = await generation.writeAudioBriefing({
        stories: [{ title: 'News', summary: 'Report [1]' }],
        greeting: { name: 'Nico', date: 'October twenty-seventh' },
        style,
        signal: new AbortController().signal,
      })
      expect(result).toBe('A script.')
      const body = JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body))
      expect(body.messages[0].content).toContain('preserve attribution and uncertainty')
      expect(body.messages[0].content).toContain('Do not include stage directions')
      expect(body.messages[0].content).toContain(
        style === 'radio'
          ? 'satirical commercial in the spirit of GTA radio'
          : 'brisk and understated',
      )
      if (style === 'radio') {
        expect(body.messages[0].content).toContain('American talk-radio shock jock')
        expect(body.messages[0].content).toContain('escalating repetition')
        expect(body.messages[0].content).toContain('without a comic setup')
        expect(body.messages[0].content).toContain('unrelated to the reporting')
        expect(body.messages[0].content).toContain('drop the act entirely for sensitive stories')
        expect(body.messages[0].content).toContain('Invent a different absurd business')
        expect(body.messages[0].content).toContain('without announcing that it is fictional')
        expect(body.messages[0].content).not.toContain('Monster Trucks')
        expect(body.messages[1].content).toContain('Hey Nico')
      } else {
        expect(body.messages[0].content).not.toContain('shock jock')
        expect(body.messages[1].content).toContain('Hello, Nico.')
      }
      expect(body.messages[1].content).not.toContain('[1]')
    },
  )

  it.each(['professional', 'radio'] as const)(
    'limits the %s script to appropriate emotion cues when speech supports them',
    async (style) => {
      const fetcher = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValue(
          Response.json({ choices: [{ message: { content: '[calm] Here is the news.' } }] }),
        )
      const generation = createLocalGeneration({
        baseUrl: 'http://inference/v1',
        generationModel: 'gemma',
        embeddingModel: 'embedding',
      })
      await generation.writeAudioBriefing({
        stories: [],
        greeting: { name: '', date: 'October twenty-seventh' },
        style,
        emotionCues: true,
        signal: new AbortController().signal,
      })
      const system = JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body)).messages[0].content
      expect(system).toContain('For sensitive news use only [calm] or [empathetic]')
      expect(system.includes('[excited]')).toBe(style === 'radio')
      if (style === 'radio') {
        expect(system).toContain('Leave ordinary news untagged')
        expect(system).not.toContain('Begin each news item with [calm]')
      } else {
        expect(system).toContain('Leave routine news, the greeting and the sign-off untagged')
        expect(system).not.toContain('[curious]')
        expect(system).not.toContain('[grateful]')
      }
      expect(system).not.toContain('Do not include stage directions')
    },
  )

  it('rejects a truncated script rather than sending it to speech', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      Response.json({ choices: [{ finish_reason: 'length', message: { content: 'Incomplete' } }] }),
    )
    const generation = createLocalGeneration({
      baseUrl: 'http://inference/v1',
      generationModel: 'gemma',
      embeddingModel: 'embedding',
    })
    await expect(
      generation.writeAudioBriefing({
        stories: [],
        greeting: { name: '', date: 'October twenty-seventh' },
        style: 'professional',
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow('truncated')
  })
})
