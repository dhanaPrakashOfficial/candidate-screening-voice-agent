// Entry point. One button (Initiate) runs the whole flow: check the machine,
// load the speech model, greet, then start the hands-free interruptible loop.

import { CHECKS, STATUS } from "./checks.js";
import { durationOf } from "./audio.js";
import { createVAD } from "./vad.js";
import * as stt from "./stt.js";
import * as tts from "./tts.js";
import * as brain from "./brain.js";
import * as ui from "./ui.js";

const GREETING = "Hi there! I'm ready and listening — go ahead whenever you are.";

// Selectable Groq models. The server validates against the same allowlist.
const MODELS = [
  { id: "llama-3.1-8b-instant",    label: "Llama 3.1 8B — fastest" },
  { id: "llama-3.3-70b-versatile", label: "Llama 3.3 70B — smartest" },
  { id: "openai/gpt-oss-20b",      label: "GPT-OSS 20B" },
  { id: "qwen/qwen3.6-27b",        label: "Qwen 3.6 27B" },
];

const state = {
  webGPU: false,
  voices: [],
  history: [],
  vad: null,
  running: false,
  processing: false, // mid transcribe+reply — drop new speech until done
  speaking: false, // agent's voice is playing — new speech interrupts it
  muted: false,
};

/* ---------- voice activity detection ---------- */

// Slider 0..100 → VAD threshold. Higher sensitivity = lower threshold = easier
// to trigger. Default (50) → 0.35, forgiving enough for quiet USB mics.
function thresholdsFor(sens) {
  const positive = 0.55 - (sens / 100) * 0.4; // 0.55 (calm) .. 0.15 (twitchy)
  return {
    positiveSpeechThreshold: positive,
    negativeSpeechThreshold: Math.max(0.1, positive - 0.15),
  };
}

function buildVad() {
  return createVAD({ onSpeechStart, onSpeechEnd, onMisfire, ...thresholdsFor(ui.sensitivity()) });
}

/* ---------- speech output ---------- */

function currentVoice() {
  return state.voices.find((v) => v.name === ui.selectedVoice()) ?? null;
}

async function say(text) {
  state.speaking = true;
  try {
    await tts.speak(text, { voice: currentVoice() });
  } catch (error) {
    ui.logSys(`speech failed: ${error.message}`, "fail");
  } finally {
    state.speaking = false;
  }
}

/* ---------- one turn ---------- */

async function handleUtterance(samples, seconds) {
  if (state.processing) return;
  state.processing = true;
  ui.setStatus("thinking", "thinking");

  try {
    const t0 = performance.now();
    const text = await stt.transcribe(samples, seconds);
    if (!text) {
      ui.logSys(`no speech in ${seconds.toFixed(1)}s of audio`, "warn");
      return;
    }
    ui.addTurn("user", text);
    ui.logSys(`transcribed in ${Math.round(performance.now() - t0)}ms`);
    state.history.push({ role: "user", content: text });

    const t1 = performance.now();
    const reply = await brain.reply(state.history, ui.selectedModel());
    state.history.push({ role: "assistant", content: reply });
    ui.addTurn("agent", reply);
    ui.logSys(`replied in ${Math.round(performance.now() - t1)}ms`);

    state.processing = false;
    ui.setStatus("speaking", "speaking");
    await say(reply);
  } catch (error) {
    ui.alert(`Something went wrong on that turn: ${error.message}`, "fail");
    ui.logSys(`turn failed: ${error.message}`, "fail");
  } finally {
    state.processing = false;
    if (state.running) ui.setStatus("listening", "listening");
  }
}

/* ---------- VAD callbacks ---------- */

function onSpeechStart() {
  if (state.speaking) {
    tts.stop();
    state.speaking = false;
    ui.logSys("interrupted");
  }
}

function onSpeechEnd(audio) {
  handleUtterance(audio, durationOf(audio));
}

function onMisfire() {
  ui.logSys("ignored a blip (too short)", "warn");
}

/* ---------- checks + model ---------- */

async function runChecks() {
  const context = {};
  const failures = [];

  for (const check of CHECKS) {
    let result;
    try {
      result = await check.run(context);
    } catch (error) {
      result = { status: STATUS.FAIL, detail: error.message };
    }
    const kind = result.status === STATUS.PASS ? ""
               : result.status === STATUS.FAIL ? "fail" : "warn";
    ui.logSys(`${check.name}: ${result.status}${result.detail ? ` (${result.detail})` : ""}`, kind);

    if (check.id === "webgpu") state.webGPU = result.status === STATUS.PASS;
    if (result.status === STATUS.FAIL && !check.optional) failures.push(check);
  }

  // Release the check's mic probe; VAD opens its own.
  context.micStream?.getTracks().forEach((track) => track.stop());
  return failures;
}

function onModelProgress(report) {
  if (report.status !== "progress" || !report.file) return;
  ui.setStatus("loading", `loading model ${Math.round(report.progress ?? 0)}%`);
}

/* ---------- initiate / stop ---------- */

async function initiate() {
  if (state.running) return;

  ui.setInitiate("busy");

  ui.setStatus("checking", "checking your setup");
  const failures = await runChecks();
  if (failures.length) {
    ui.alert(`Can't start — ${failures.map((f) => f.name).join(", ")} failed. `
           + "Check microphone permissions, then try again.", "fail");
    return reset();
  }

  ui.setStatus("loading", "loading speech model");
  try {
    if (!stt.isLoaded()) await stt.load({ useWebGPU: state.webGPU, onProgress: onModelProgress });
  } catch (error) {
    ui.alert(`Couldn't load the speech model: ${error.message}`, "fail");
    return reset();
  }

  ui.setStatus("loading", "starting microphone");
  try {
    if (!state.vad) state.vad = await buildVad();
    state.vad.start();
  } catch (error) {
    ui.alert(`Couldn't start the microphone: ${error.message}`, "fail");
    return reset();
  }

  state.running = true;
  ui.setInitiate("active");
  ui.setCallActive(true);

  // The first output: greet, then hand over to listening.
  state.history.push({ role: "assistant", content: GREETING });
  ui.addTurn("agent", GREETING);
  ui.setStatus("speaking", "speaking");
  await say(GREETING);
  if (state.running) ui.setStatus("listening", "listening");
}

function stop() {
  state.vad?.pause();
  tts.stop();
  state.running = false;
  state.speaking = false;
  state.muted = false;
  ui.setStatus("idle", "idle");
  ui.setInitiate("idle");
  ui.setCallActive(false);
  ui.logSys("call ended");
}

function reset() {
  ui.setStatus("idle", "idle");
  ui.setInitiate("idle");
  ui.setCallActive(false);
}

/* ---------- mute + live sensitivity ---------- */

function toggleMute() {
  if (!state.running) return;
  state.muted = !state.muted;
  if (state.muted) state.vad?.pause();
  else state.vad?.start();
  ui.setMuted(state.muted);
  ui.logSys(state.muted ? "microphone muted" : "microphone unmuted");
}

// Rebuild the VAD with the new threshold. destroy() releases the old mic first,
// so we don't stack streams. Debounced so dragging the slider doesn't thrash it.
let sensitivityTimer = null;
function onSensitivityChange() {
  if (!state.running) return; // otherwise it just applies on the next Initiate
  clearTimeout(sensitivityTimer);
  sensitivityTimer = setTimeout(async () => {
    try { state.vad?.destroy(); } catch { /* ignore */ }
    state.vad = await buildVad();
    if (!state.muted) state.vad.start();
    ui.logSys(`interruption sensitivity → ${ui.sensitivity()}`);
  }, 400);
}

/* ---------- wiring ---------- */

ui.onInitiate(initiate);
ui.onEndCall(stop);
ui.onMute(toggleMute);
ui.onSensitivity(onSensitivityChange);
ui.setStatus("idle", "idle");
ui.fillModels(MODELS, MODELS[0].id);

tts.listVoices().then((voices) => {
  state.voices = voices;
  if (!voices.length) {
    ui.alert("No speech voices are installed on this machine — the agent can't talk.", "warn");
    return;
  }
  ui.fillVoices(voices, tts.pickDefault(voices)?.name);
});
