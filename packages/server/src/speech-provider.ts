import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { speechParagraphs, wavDuration } from '@dn/domain'
import type { AudioBriefingStyle } from '@dn/schemas'
import { DRAMA_MODEL, type SpeakerReference, synthesizeBriefing } from './audio-briefing-speech.ts'

// A provider owns its transport, audio format and any chunking requirements.
export interface SpeechProvider {
  emotionCues: boolean
  prepare(script: string, style: AudioBriefingStyle): { transcript: string; parts: string[] }
  synthesize(
    text: string,
    signal: AbortSignal,
    style: AudioBriefingStyle,
  ): Promise<{ bytes: Buffer; contentType: string }>
}

// Record cues against the next spoken word. Splitting plain text keeps directions
// out of the word budget and prevents a cue being stranded at the end of a clip.
function prepareDrama(script: string, style: AudioBriefingStyle) {
  const allowed = new Set(['calm', 'empathetic', 'curious', 'grateful'])
  if (style === 'radio') {
    allowed.add('confident')
    allowed.add('excited')
  }
  const cues = new Map<number, string>()
  let index = 0
  const transcript = script
    .replace(/<\|[^|\n]*\|>|<\/?[a-z]+>/gi, '')
    .replace(/(\S)\[/g, '$1 [')
    .replace(/\[([^\]\n]*)\][ \t]*|\S+/g, (token, cue: string | undefined) => {
      if (cue === undefined) {
        index++
        return token
      }
      if (allowed.has(cue)) cues.set(index, cue)
      return ''
    })
    .trim()
  if (!transcript) throw new Error('Audio script is empty')
  index = 0
  const parts = dramaRecordings(transcript).map((part) =>
    part.replace(/\S+/g, (word) => {
      const cue = cues.get(index++)
      return cue ? `[${cue}] ${word}` : word
    }),
  )
  return { transcript, parts }
}

// Leave headroom within Drama 3's 71 seconds for pauses, numbers and a slower presenter.
const MAX_DRAMA_WORDS = 100
const sentences = new Intl.Segmenter('en', { granularity: 'sentence' })

// A speaker number only identifies a voice within one request. Keep adjacent
// passages in the same take whenever they fit, without cutting a sentence to fill it.
function dramaRecordings(transcript: string): string[] {
  const recordings: string[] = []
  let words = 0
  for (const part of speechParagraphs(transcript).flatMap(splitDramaParagraph)) {
    const count = part.split(/\s+/).length
    if (words && words + count <= MAX_DRAMA_WORDS) {
      recordings[recordings.length - 1] += `\n\n${part}`
      words += count
    } else {
      recordings.push(part)
      words = count
    }
  }
  return recordings
}

function splitDramaParagraph(paragraph: string): string[] {
  if (paragraph.split(/\s+/).length <= MAX_DRAMA_WORDS) return [paragraph]

  const parts: string[] = []
  let start = 0
  let count = 0
  function cut(end: number) {
    // Keep paragraph breaks so the speech adapter can add pauses between stories.
    parts.push(paragraph.slice(start, end).trim())
    start = end
    count = 0
  }
  for (const { segment, index } of sentences.segment(paragraph)) {
    const words = [...segment.matchAll(/\S+/g)]
    if (count && count + words.length > MAX_DRAMA_WORDS) cut(index)
    for (const word of words) {
      // Fall back to word boundaries only for a single oversized sentence.
      if (count === MAX_DRAMA_WORDS) cut(index + word.index)
      count++
    }
  }
  if (count) cut(paragraph.length)
  return parts
}

async function optionalFile(path: string) {
  try {
    return await readFile(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

async function readReference(directory: string, style: AudioBriefingStyle) {
  const [wav, text] = await Promise.all([
    optionalFile(join(directory, `${style}.wav`)),
    optionalFile(join(directory, `${style}.txt`)),
  ])
  if (!wav && !text) return undefined
  const transcript = text?.toString('utf8').trim()
  if (!wav || !transcript) throw new Error(`Expected both ${style}.wav and a nonempty ${style}.txt`)
  // Drama 3 truncates longer clips, leaving the transcript out of sync.
  const seconds = wavDuration(wav)
  if (seconds <= 0 || seconds > 30)
    throw new Error(`${style}.wav must contain audio and be at most 30 seconds long`)
  return { speaker_ref_b64: wav.toString('base64'), speaker_ref_text: transcript }
}

export function createSpeechProvider(env: NodeJS.ProcessEnv = process.env): SpeechProvider | null {
  const endpoint = env.AUDIO_PROTOTYPE_TTS_URL
  const key = env.AUDIO_PROTOTYPE_TTS_API_KEY
  if (!endpoint) return null
  const model = env.AUDIO_PROTOTYPE_TTS_MODEL || 'kokoro'
  const voice = env.AUDIO_PROTOTYPE_TTS_VOICE || 'af_heart'
  const directory = model === DRAMA_MODEL && env.AUDIO_PROTOTYPE_TTS_REFERENCE_DIR
  // Each briefing gets a fresh provider. Keep the same clip even if files change mid-show.
  const references = new Map<AudioBriefingStyle, SpeakerReference | undefined>()
  return {
    emotionCues: model === DRAMA_MODEL,
    prepare:
      model === DRAMA_MODEL
        ? prepareDrama
        : (transcript) => ({ transcript, parts: speechParagraphs(transcript) }),
    async synthesize(text, signal, style) {
      if (directory && !references.has(style)) {
        references.set(style, await readReference(directory, style))
      }
      const speaker = references.get(style) ?? voice
      return {
        bytes: await synthesizeBriefing(text, endpoint, key, model, speaker, signal, style),
        contentType: 'audio/wav',
      }
    },
  }
}
