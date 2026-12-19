import { describe, expect, it, vi } from 'vitest'
import { synthesizeBriefing } from './audio-briefing-speech.ts'
import { createSpeechProvider } from './speech-provider.ts'

function wav() {
  const result = Buffer.alloc(46)
  result.write('RIFF', 0)
  result.writeUInt32LE(38, 4)
  result.write('WAVEfmt ', 8)
  result.writeUInt32LE(16, 16)
  result.writeUInt16LE(1, 20)
  result.write('data', 36)
  result.writeUInt32LE(2, 40)
  return result
}

describe('audio briefing speech', () => {
  it('speeds up professional speech while keeping pauses and emotions outside the fast tags', async () => {
    const fetcher = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(wav()))
    try {
      const provider = createSpeechProvider({
        AUDIO_PROTOTYPE_TTS_URL: 'http://tts',
        AUDIO_PROTOTYPE_TTS_MODEL: 'drama-3',
      })
      await provider?.synthesize(
        'Welcome. [calm] The bridge is open.\n\n[grateful] Thanks for listening.',
        new AbortController().signal,
        'professional',
      )
      const body = JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body))
      expect(body.input).toContain(
        '<fast>Welcome.</fast> [calm] <fast>The bridge is open.</fast> [short pause] [grateful] <fast>Thanks for listening.</fast>',
      )
      expect(body).not.toHaveProperty('speed')
    } finally {
      fetcher.mockRestore()
    }
  })

  it('splits Drama 3 at sentence boundaries and repeats the speaker tag and seed', async () => {
    const provider = createSpeechProvider({
      AUDIO_PROTOTYPE_TTS_URL: 'http://tts',
      AUDIO_PROTOTYPE_TTS_MODEL: 'drama-3',
    })
    if (!provider) throw new Error('Missing speech provider')
    const first = `Welcome.\n\n${'First story. '.repeat(39).trim()}`
    const second = `Next, ${'more news '.repeat(20)}from home.`
    const { transcript, parts } = provider.prepare(`${first} [confident] ${second}`, 'radio')
    expect(transcript).toBe(`${first} ${second}`)
    expect(parts).toEqual([first, `[confident] ${second}`])
    const fetcher = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => new Response(wav()))
    try {
      for (const part of parts)
        await provider.synthesize(part, new AbortController().signal, 'radio')
      const bodies = fetcher.mock.calls.map(([, init]) => JSON.parse(String(init?.body)))
      expect(bodies).toEqual(
        parts.map((part) => ({
          model: 'drama-3',
          input: `<|speaker:0|> [warm, conversational radio host, lively but unhurried] ${part.replace('\n\n', ' [short pause] ')}`,
          seed: 42,
          max_tokens: 1536,
          response_format: 'wav',
          voice: 'af_heart',
        })),
      )
    } finally {
      fetcher.mockRestore()
    }
  })

  it('bounds a single long sentence for Drama 3 and leaves Kokoro unchanged', () => {
    const words = Array.from({ length: 205 }, (_, i) => `word${i}`)
    const text = words.join(' ')
    const split = (model: string) =>
      createSpeechProvider({
        AUDIO_PROTOTYPE_TTS_URL: 'http://tts',
        AUDIO_PROTOTYPE_TTS_MODEL: model,
      })?.prepare(text, 'professional').parts
    expect(split('drama-3')).toEqual([
      words.slice(0, 100).join(' '),
      words.slice(100, 200).join(' '),
      words.slice(200).join(' '),
    ])
    expect(split('kokoro')).toEqual([text])
  })

  it('only accepts approved emotions and keeps a cue at a word boundary with its sentence', () => {
    const provider = createSpeechProvider({
      AUDIO_PROTOTYPE_TTS_URL: 'http://tts',
      AUDIO_PROTOTYPE_TTS_MODEL: 'drama-3',
    })
    const first = `${'News '.repeat(99)}today.`
    const script = `[excited] ${first}[empathetic]Families received aid. [shouting] <|speaker:2|>Thanks.`
    expect(provider?.prepare(script, 'professional')).toEqual({
      transcript: `${first} Families received aid. Thanks.`,
      parts: [first, '[empathetic] Families received aid. Thanks.'],
    })
    expect(() => provider?.prepare('[grateful]', 'radio')).toThrow('empty')
  })

  it('sends the entire script once using Kokoro defaults without authentication', async () => {
    const fetcher = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(wav()))
    try {
      const provider = createSpeechProvider({ AUDIO_PROTOTYPE_TTS_URL: 'http://tts' })
      const result = await provider?.synthesize(
        'First sentence. Second sentence.',
        new AbortController().signal,
        'radio',
      )
      expect(result?.bytes).toEqual(wav())
      expect(fetcher).toHaveBeenCalledTimes(1)
      const [url, init] = fetcher.mock.calls[0] ?? []
      expect(url).toBe('http://tts')
      expect(JSON.parse(String(init?.body))).toEqual({
        model: 'kokoro',
        input: 'First sentence. Second sentence.',
        voice: 'af_heart',
        response_format: 'wav',
      })
      expect(new Headers(init?.headers).has('authorization')).toBe(false)
    } finally {
      fetcher.mockRestore()
    }
  })

  it('forwards an optional key and rejects errors and invalid audio', async () => {
    const fetcher = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response('not wav'))
    try {
      const run = () =>
        synthesizeBriefing(
          'Hello.',
          'http://tts',
          'secret',
          'kokoro',
          'af_heart',
          new AbortController().signal,
        )
      await expect(run()).rejects.toThrow('503')
      expect(new Headers(fetcher.mock.calls[0]?.[1]?.headers).get('authorization')).toBe(
        'Bearer secret',
      )
      await expect(run()).rejects.toThrow('invalid WAV')
    } finally {
      fetcher.mockRestore()
    }
  })

  it('normalizes streaming WAV length placeholders after buffering', async () => {
    const streaming = wav()
    streaming.writeUInt32LE(0xffffffff, 4)
    streaming.writeUInt32LE(0xffffffff, 40)
    const fetcher = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(streaming))
    try {
      const result = await synthesizeBriefing(
        'Hello.',
        'http://tts',
        undefined,
        'kokoro',
        'af_heart',
        new AbortController().signal,
      )
      expect(result.readUInt32LE(4)).toBe(result.length - 8)
      expect(result.readUInt32LE(40)).toBe(2)
    } finally {
      fetcher.mockRestore()
    }
  })
})
