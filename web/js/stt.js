// Speech recognition, running in the browser. The built-in SpeechRecognition
// API is simpler but streams audio to Google; running the model locally keeps
// it on the machine. First use downloads the model, then it is cached.

// Pinned: 3.8.1 is the last v3, and a floating version could change the
// pipeline API underneath this.
import { pipeline } from "https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1";

// tiny.en (~40 MB) is the smallest model — the bet is a small model plus a good
// pipeline is enough. Swap to base/small here if accuracy falls short.
const MODEL_ID = "onnx-community/whisper-tiny.en";

const MINIMUM_SECONDS = 0.4; // shorter than this is a click, not speech

let transcriber = null;

export const isLoaded = () => transcriber !== null;

export async function load({ useWebGPU = false, onProgress } = {}) {
  transcriber = await pipeline("automatic-speech-recognition", MODEL_ID, {
    device: useWebGPU ? "webgpu" : "wasm",
    dtype: useWebGPU ? "fp32" : "q8", // quantised on CPU
    progress_callback: onProgress,
  });
  return { model: MODEL_ID, backend: useWebGPU ? "webgpu" : "wasm" };
}

export async function transcribe(samples, seconds) {
  if (!transcriber) throw new Error("model not loaded");
  // Whisper will hallucinate words out of a fraction of a second of room tone.
  if (seconds < MINIMUM_SECONDS) return null;

  const result = await transcriber(samples);
  const text = result?.text?.trim() ?? "";
  return text.length > 0 ? text : null;
}

export const modelName = MODEL_ID;
