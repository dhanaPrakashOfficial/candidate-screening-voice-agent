// Speech recognition, running in the browser. The built-in SpeechRecognition
// API is simpler but streams audio to Google; running the model locally keeps
// it on the machine. First use downloads the model, then it is cached.
//
// This mirrors the setup that proved most accurate in testing: multilingual
// whisper-base pinned to English, fp32 encoder + q4 decoder, and — the part
// that matters most — explicit language/task options on every call.

import { pipeline } from "https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.5.1";

const MODEL_ID = "onnx-community/whisper-base";

// Passed on every transcription. Pinning language + task stops Whisper from
// guessing the language or silently translating, which was a big accuracy leak.
const TRANSCRIBE_OPTS = { language: "english", task: "transcribe" };

// Whisper emits one of these stock phrases when it hears near-silence — drop
// them so a stray breath doesn't become a spoken "thank you".
const HALLUCINATION = /^(thank you\.?|thanks for watching\.?|you|\.+)$/i;

const MINIMUM_SECONDS = 0.4; // shorter than this is a click, not speech

let transcriber = null;

export const isLoaded = () => transcriber !== null;

export async function load({ useWebGPU = false, onProgress } = {}) {
  transcriber = await pipeline("automatic-speech-recognition", MODEL_ID, {
    device: useWebGPU ? "webgpu" : "wasm",
    // fp32 encoder keeps quality; q4 decoder keeps it fast and small. On CPU,
    // fall back to a plain q8 which behaves better without a GPU.
    dtype: useWebGPU ? { encoder_model: "fp32", decoder_model_merged: "q4" } : "q8",
    progress_callback: onProgress,
  });
  return { model: MODEL_ID, backend: useWebGPU ? "webgpu" : "wasm" };
}

export async function transcribe(samples, seconds) {
  if (!transcriber) throw new Error("model not loaded");
  if (seconds < MINIMUM_SECONDS) return null;

  const result = await transcriber(samples, TRANSCRIBE_OPTS);
  const text = (result?.text ?? "").trim();
  if (!text || HALLUCINATION.test(text)) return null;
  return text;
}

export const modelName = MODEL_ID;
