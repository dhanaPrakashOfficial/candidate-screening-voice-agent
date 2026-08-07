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
  onSpeechStart,
  onSpeechEnd,
  onMisfire,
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
    // Keep ~300 ms of audio before speech onset and a little after, so the
    // first and last words aren't clipped — clipped edges wreck transcription.
    preSpeechPadFrames: 10,
    redemptionFrames: 10,
    // Accept short utterances ("hi", "yes") instead of rejecting them as blips.
    minSpeechFrames: 2,
    onSpeechStart,
    onSpeechEnd, // (audio: Float32Array @ 16 kHz mono)
    onVADMisfire: onMisfire,
  });

  return {
    start: () => vad.start(),
    pause: () => vad.pause(),
    destroy: () => vad.destroy?.(),
  };
}
