/**
 * Speech recognition, running entirely in this browser.
 *
 * The obvious alternative is the built-in SpeechRecognition API — two lines of
 * code — but in Chrome it streams the microphone to Google's servers. This is a
 * screening call: what the candidate says should not leave the machine. So the
 * model runs here instead.
 *
 * Cost of that choice: a one-off download on first use, cached by the browser
 * afterwards. Every run after the first is fully offline.
 */

// Pinned deliberately. 3.8.1 is the last of the v3 line and the API it exposes
// is the one this code was written against; a floating version would let a
// major release change the pipeline signature underneath a working demo.
import { pipeline } from "https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1";

/**
 * whisper-tiny.en — around 40 MB, English only.
 *
 * Chosen to make a point rather than as a compromise: the claim on the front
 * of this repo is that a small model plus a good pipeline beats a large model,
 * and tiny is the smallest thing worth defending. Moving up to base or small
 * is a one-line change if the accuracy proves insufficient.
 */
const MODEL_ID = "onnx-community/whisper-tiny.en";

/** Below this, a recording is a stray click rather than speech. */
const MINIMUM_SECONDS = 0.4;

let transcriber = null;

export const isLoaded = () => transcriber !== null;

/**
 * Downloads and prepares the model.
 *
 * WebGPU is several times faster where it exists, but it is not required —
 * WASM is the fallback and it works. The caller decides, because the readiness
 * checks have already established which is available.
 */
export async function load({ useWebGPU = false, onProgress } = {}) {
  transcriber = await pipeline("automatic-speech-recognition", MODEL_ID, {
    device: useWebGPU ? "webgpu" : "wasm",
    // fp32 on GPU; quantised on CPU, where the smaller weights matter more
    // than the precision lost.
    dtype: useWebGPU ? "fp32" : "q8",
    progress_callback: onProgress,
  });
  return { model: MODEL_ID, backend: useWebGPU ? "webgpu" : "wasm" };
}

/**
 * Turns 16 kHz mono samples into text.
 *
 * Returns null for audio too short to contain speech, rather than letting the
 * model hallucinate words out of a quarter-second of room tone — which it will
 * happily do.
 */
export async function transcribe(samples, seconds) {
  if (!transcriber) throw new Error("model not loaded");
  if (seconds < MINIMUM_SECONDS) return null;

  const result = await transcriber(samples);
  const text = result?.text?.trim() ?? "";
  return text.length > 0 ? text : null;
}

export const modelName = MODEL_ID;
