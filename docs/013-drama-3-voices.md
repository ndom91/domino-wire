# Keeping a Drama 3 presenter across recordings

Use one short reference recording per briefing style. Send the same recording and its exact transcript with every speech request for that style. This requires an encoder-capable Drama 3 projector on the inference host. Until then, Domino Wire combines adjacent passages that fit its 100-word limit.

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

## Enabling reference audio

The live endpoint returned HTTP 400 with “this model has no voice encoder” when sent a generated WAV and its transcript. Sending references to that deployment would break synthesis. Domino Wire does not send them yet.

1. Use a llama.cpp build containing the [Drama 3 voice cloning change](https://github.com/ggml-org/llama.cpp/commit/34ff2e047ce520b1d83bd274bf3ff0bfbc72a69b). Check the projector as well as the server. An older projector may contain only the decoder. The new converter writes `clip.has_audio_encoder` and uses the Fish S2 speaker encoder. The separate `clip.has_gen_audio_encoder` field alone is insufficient.
2. If necessary, regenerate the projector from the [original checkpoint](https://huggingface.co/fishaudio/drama-3) including `codec.pth`, following the [conversion instructions](https://github.com/ggml-org/llama.cpp/blob/master/docs/multimodal/tts.md#drama-3). From a compatible llama.cpp checkout, run `python convert_hf_to_gguf.py path/to/drama-3 --mmproj --outtype bf16 --outfile mmproj-drama3.gguf`. Load that projector with the matching backbone.
3. Test the existing `/v1/audio/speech` route with a clean, single-speaker WAV and its verbatim transcript. Add `speaker_ref_b64` (base64 WAV bytes without a data URL prefix) and `speaker_ref_text` to the JSON request. Omit `voice`. Use a generated or licensed presenter clip without music, other speakers or reader data. The encoder uses at most the first 30 seconds. Start with about 8–12 seconds.
4. Repeat the three-passage test before wiring the references into the provider. Check the speaker, missing words, accidental repetition of the reference, and time to first audio. Use a separate fixed clip for each style. Keep the original reference for every paragraph so imperfections do not accumulate.
