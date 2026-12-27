// Voice activity detection with Silero VAD (via @ricky0123/vad-web). Reports
// when speech starts and ends; the audio handed back on speech-end is 16 kHz
// mono — exactly Whisper's input, which the next commit will use.

import { MicVAD } from "https://cdn.jsdelivr.net/npm/@ricky0123/vad-web@0.0.30/+esm";

// The wrapper loads a worklet and the Silero model from baseAssetPath, and the
// onnxruntime wasm from onnxWASMBasePath. That wasm MUST match the onnxruntime
// the library bundles (1.23.2) or it fails to start.
const VAD_ASSETS = "https://cdn.jsdelivr.net/npm/@ricky0123/vad-web@0.0.30/dist/";
const ORT_WASM = "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.23.2/dist/";

export async function createVAD({
  // Defaults matter: the library spreads these over its own no-ops, so an
  // undefined callback replaces one and throws on the next utterance.
  onSpeechStart = () => {},
  onSpeechRealStart = () => {},
  onSpeechEnd,
  onMisfire = () => {},
  // How confident the model must be that a frame is speech. Lower = more
  // sensitive (interrupts more easily); higher = needs clearer speech.
  positiveSpeechThreshold = 0.5,
  negativeSpeechThreshold = 0.35,
} = {}) {
  const vad = await MicVAD.new({
    baseAssetPath: VAD_ASSETS,
    onnxWASMBasePath: ORT_WASM,
    positiveSpeechThreshold,
    negativeSpeechThreshold,
    // These are in milliseconds. 0.0.30 renamed them from *Frames to *Ms and
    // silently ignores the old names, so a typo here falls back to defaults
    // (1400 ms end-of-turn wait, 400 ms minimum speech) without any warning.
    //
    // Audio kept from before speech onset, so the first word isn't clipped —
    // clipped edges wreck transcription.
    preSpeechPadMs: 300,
    // Silence that ends a turn. Shorter replies sooner but splits an answer at
    // every "um"; this is long enough to hold a thinking pause.
    redemptionMs: 800,
    // Below this a sound is a blip, not speech. Low enough to keep "yes"/"hi".
    minSpeechMs: 250,
    onSpeechStart, // first frame over threshold — fires on coughs and echo too
    onSpeechRealStart, // minSpeechMs of speech — safe to act on
    onSpeechEnd, // (audio: Float32Array @ 16 kHz mono)
    onVADMisfire: onMisfire,
  });

  return {
    start: () => vad.start(),
    pause: () => vad.pause(),
    destroy: () => vad.destroy?.(),
  };
}
