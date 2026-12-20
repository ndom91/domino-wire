# Keeping a Drama 3 presenter across recordings

Use one short reference recording per briefing style. Send the same recording and its exact transcript with every speech request for that style. This requires an encoder-capable Drama 3 projector on the inference host. Domino Wire also combines adjacent passages that fit its 100-word limit.

## Using the bundled presenters

The repository includes two synthetic Drama 3 presenters in [infra/compose/voices](../infra/compose/voices/). With `AUDIO_PROTOTYPE_TTS_MODEL=drama-3` and an encoder-capable projector, Compose uses them automatically. No separate download is needed.

| Style | Single-speaker PCM WAV | Verbatim transcript, UTF-8 |
| --- | --- | --- |
| Professional | `professional.wav` | `professional.txt` |
| Radio Show | `radio.wav` | `radio.txt` |

For a custom presenter, use a clean generated or licensed clip without music, other speakers or listener data. Aim for 8–12 seconds. The transcript should include only the spoken words. The adapter rejects incomplete pairs, empty transcripts and recordings over 30 seconds.

Compose mounts the directory read-only into the web container at `/voices`. The clips stay outside the Docker image. For private replacements, mount a separate directory at `/voices` using a local Compose override. Outside Compose, set `AUDIO_PROTOTYPE_TTS_REFERENCE_DIR` to the absolute directory path. New briefings pick up file changes without a restart. Check how the inference proxy handles request logs, since each request includes the clip and its transcript.

The provider reads the chosen pair once per briefing and sends `speaker_ref_b64` and `speaker_ref_text` instead of `voice` on every recording. If both files for a style are absent, the provider uses seed-only generation. Other speech models ignore these files.

## What the controls do

- `seed: 42` is already set. It seeds the sampler. Changing the words or directions changes the model’s predictions even with the same sequence of random draws.
- `<|speaker:0|>` identifies the first character within a generation. Without a reference, llama.cpp adds that tag by default and starts each request with a fresh context. It has no record of the previous presenter.
- A direction such as “deep, gravelly male baritone” describes a performance. Different voices can satisfy it. The Kokoro voice name `af_heart` does not select a Drama 3 speaker.

See [Fish Audio’s speaker and reference examples](https://docs.fish.audio/features/text-to-speech/drama-3#multi-speaker-dialogue), the [llama.cpp speech API](https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md#post-tts-generate-speech-audio-from-text) and [Drama 3 prompt construction](https://github.com/ggml-org/llama.cpp/blob/34ff2e047ce520b1d83bd274bf3ff0bfbc72a69b/tools/mtmd/mtmd-helper-gen.cpp).

## Local endpoint test, 19 December 2026

Three short English passages about a bridge, a library and a comet used the same Radio Show delivery direction and speaker tag. I compared the passages in pairs using the [3D-Speaker English CAMPPlus model](https://github.com/k2-fsa/sherpa-onnx/releases/tag/speaker-recongition-models). Higher cosine similarity means the voices were closer in this test.

| Recording method | Lowest to highest similarity across the three pairs |
| --- | --- |
| Separate requests, seed 42 | 0.27–0.72 |
| Separate requests, seed 2026 | 0.58–0.75 |
| One request, seed 42, divided at the two pauses for comparison | 0.87–0.93 |

This small sample supports combining passages. It does not establish a best seed or a threshold for matching speakers. Larger requests also delay playback, and the 1,536-frame budget allows about 71 seconds. Keep the existing limit to reduce the risk of clipping.

## Local endpoint retest, 20 December 2026

After the inference host update, the same endpoint accepted reference audio. Three separate Radio Show requests about library hours, a comet and weekend trains used seed 42 and identical directions in both runs. Pairwise speaker similarity ranged from 0.46 to 0.61 without a reference and 0.885 to 0.910 with a fixed 7.7-second reference. Transcribing the results showed no repetition of the reference. This small test does not guarantee identity across different performances.

## Inference host requirements

If the endpoint returns HTTP 400 with “this model has no voice encoder”, check the inference host configuration.

1. Use a llama.cpp build containing the [Drama 3 voice cloning change](https://github.com/ggml-org/llama.cpp/commit/34ff2e047ce520b1d83bd274bf3ff0bfbc72a69b). Check the projector as well as the server. An older projector may contain only the decoder. The new converter writes `clip.has_audio_encoder` and uses the Fish S2 speaker encoder. The separate `clip.has_gen_audio_encoder` field alone is insufficient.
2. If necessary, regenerate the projector from the [original checkpoint](https://huggingface.co/fishaudio/drama-3) including `codec.pth`, following the [conversion instructions](https://github.com/ggml-org/llama.cpp/blob/master/docs/multimodal/tts.md#drama-3). From a compatible llama.cpp checkout, run `python convert_hf_to_gguf.py path/to/drama-3 --mmproj --outtype bf16 --outfile mmproj-drama3.gguf`. Load that projector with the matching backbone.
3. Test the existing `/v1/audio/speech` route with a short WAV and its transcript. Send the WAV as raw base64 without a data URL prefix in `speaker_ref_b64`, include `speaker_ref_text` and omit `voice`. Check the speaker, missing words, accidental repetition of the reference and time to first audio across several requests.
