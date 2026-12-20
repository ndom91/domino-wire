import type { AudioBriefingStyle } from '@dn/schemas'

export const DRAMA_MODEL = 'drama-3'

const radioHost = 'deep, gravelly male baritone, American talk radio shock jock'
const radioDelivery = 'booming, rapid-fire bursts and dramatic pauses'
const radioCues = new Map([
  ['calm', 'calm, measured reporting'],
  ['empathetic', 'gentle, empathetic reporting'],
  ['curious', 'animated, intensely curious'],
  ['grateful', 'warm, grateful sign-off'],
  ['excited', 'building to an outraged roar'],
  ['confident', 'dry, deadpan punchline'],
])

// Give Drama 3 one direction for the words that follow. A standalone emotion
// immediately after the host direction can pull the delivery away from the show.
function radioParagraph(paragraph: string) {
  const directed = paragraph.replace(
    /\[(\w+)\]/g,
    (_, cue: string) => `[${radioHost}, ${radioCues.get(cue) ?? radioDelivery}]`,
  )
  return directed.startsWith('[') ? directed : `[${radioHost}, ${radioDelivery}] ${directed}`
}

function dramaInput(text: string, style: AudioBriefingStyle) {
  // Only the speech service sees these cues. A request can contain several short paragraphs.
  const paragraphs = text.split(/\n\s*\n/)
  if (style === 'radio') {
    return `<|speaker:0|> ${paragraphs.map(radioParagraph).join(' [short pause] ')}`
  }
  // Drama 3 has no numeric speed control. Reapply the pace after each emotion or pause.
  const reading = paragraphs
    .join(' [short pause] ')
    .split(/(\[[^\]]+\])/)
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => (part.startsWith('[') ? part : `<fast>${part}</fast>`))
    .join(' ')
  return `<|speaker:0|> [composed news anchor, understated and matter-of-fact, speaking briskly and clearly with a steady pitch] ${reading}`
}

export type SpeakerReference = { speaker_ref_b64: string; speaker_ref_text: string }

export async function synthesizeBriefing(
  text: string,
  endpoint: string,
  key: string | undefined,
  model: string,
  voice: string | SpeakerReference,
  signal: AbortSignal,
  style: AudioBriefingStyle = 'professional',
) {
  if (!text.trim()) throw new Error('Audio script is empty')
  // Drama 3 emits 2,048 samples per frame at 44.1 kHz. llama.cpp's default 512 frames
  // cut off speech at 23.78 s and still return a valid WAV. Allow about 71 s per request.
  const speech =
    model === DRAMA_MODEL
      ? { input: dramaInput(text, style), seed: 42, max_tokens: 1536 }
      : { input: text }
  const speaker = typeof voice === 'string' ? { voice } : voice
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(key ? { authorization: `Bearer ${key}` } : {}),
    },
    body: JSON.stringify({ model, ...speaker, response_format: 'wav', ...speech }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(180_000)]),
  })
  if (!response.ok) throw new Error(`Speech service returned ${response.status}`)
  const wav = Buffer.from(await response.arrayBuffer())
  if (
    wav.length < 12 ||
    wav.toString('ascii', 0, 4) !== 'RIFF' ||
    wav.toString('ascii', 8, 12) !== 'WAVE' ||
    (wav.readUInt32LE(4) !== 0xffffffff && wav.readUInt32LE(4) + 8 !== wav.length)
  ) {
    throw new Error('Speech service returned invalid WAV audio')
  }
  let hasSamples = false
  for (let offset = 12; offset + 8 <= wav.length; ) {
    const id = wav.toString('ascii', offset, offset + 4)
    let length = wav.readUInt32LE(offset + 4)
    // Streaming encoders do not know the file or data length when they emit the header.
    // Once buffered, write the actual sizes so browsers can seek and show the duration.
    if (id === 'data' && length === 0xffffffff) {
      length = wav.length - offset - 8
      wav.writeUInt32LE(length, offset + 4)
    }
    if (offset + 8 + length > wav.length) throw new Error('Speech service returned a truncated WAV')
    if (id === 'data' && length > 0) hasSamples = true
    offset += 8 + length + (length % 2)
  }
  if (!hasSamples) throw new Error('Speech service returned empty WAV audio')
  if (wav.readUInt32LE(4) === 0xffffffff) wav.writeUInt32LE(wav.length - 8, 4)
  return wav
}
