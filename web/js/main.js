// Entry point. One button (Initiate) runs the whole flow: check the machine,
// load the speech model, greet, then start the hands-free interruptible loop.

import { CHECKS, STATUS } from "./checks.js";
import { durationOf } from "./audio.js";
import { createVAD } from "./vad.js";
import * as stt from "./stt.js";
import * as tts from "./tts.js";
import * as brain from "./brain.js";
import * as ambience from "./ambience.js";
import * as ui from "./ui.js";

// The agent speaks first. Its opening line comes from the model rather than a
// constant here, so prompts/persona.md stays the only place the recruiter is
// described. This is the cue that the line is live — never spoken, never shown.
const CONNECTED = "<the call has just connected>";

// Delivery directions like "[happy]" are instructions for the voice, not words.
// They go to the speech engine untouched, and are stripped from everything a
// person reads or the model is shown again — a transcript full of brackets
// looks broken, and markers fed back as history end up in the call summary.
// The last two passes tidy up after a marker the model misplaced: one dropped
// before a full stop leaves a gap, and one after a trailing comma leaves the
// comma stranded ("have a great day, ." → "have a great day.").
const DIRECTION = /\[[^\]\n]{1,30}\]/g;
const unmarked = (text) => text
  .replace(DIRECTION, "")
  .replace(/\s+/g, " ")
  .replace(/\s+([,.!?;:])/g, "$1")
  .replace(/,\s*([.!?])/g, "$1")
  .trim();

// Selectable models. The server validates against the same allowlist and
// routes each one to its provider (Gemini or Groq).
const MODELS = [
  { id: "gemini-flash-lite-latest", label: "Gemini Flash-Lite — no rate limits" },
  { id: "qwen/qwen3.8-27b",    label: "Qwen 3.8 27B (Groq) — fastest, ~4 replies/min" },
  { id: "openai/gpt-oss-20b",  label: "GPT-OSS 20B" },
  { id: "openai/gpt-oss-120b", label: "GPT-OSS 120B — slower" },
];

const state = {
  webGPU: false,
  call: null, // the scenario, read once at Initiate and fixed for the call
  history: [],
  vad: null,
  running: false,
  speaking: false, // agent's voice is playing — new speech interrupts it
  muted: false,
  // Bumped whenever the candidate takes the floor (starts talking, or finishes
  // an utterance) and when the call ends. A turn that finds it changed after
  // an await is stale: someone newer owns the floor, so it must not speak.
  floor: 0,
  // What the call has gathered. Sent with every turn, since the server keeps
  // no state: checklist answers by item number, and abusive turns so far.
  checklist: [],
  progress: { learned: {}, incidents: 0, drift: 0 },
  // The closing line after abuse is not interruptible — the call is ending.
  closing: false,
};

let defaults = {}; // what /api/call loaded the form with

// Must number the items exactly as serve.py's checklist_items does: one per
// non-blank line, whitespace collapsed, at most 12. A blank form means the
// server falls back to its default list, so the page does too.
function checklistOf(call) {
  const parse = (text) => (text ?? "").split("\n")
    .map((line) => line.split(/\s+/).filter(Boolean).join(" "))
    .filter(Boolean).slice(0, 12);
  const items = parse(call.checklist);
  return items.length ? items : parse(defaults.checklist);
}

// Folds a turn's result into the call's progress and the page.
function record(turn) {
  Object.assign(state.progress.learned, turn.learned);
  if (turn.conduct !== "ok") {
    state.progress.incidents += 1;
    ui.logSys(`conduct: ${turn.conduct} (${state.progress.incidents} this call)`, "warn");
  }
  // Consecutive replies that ignored the call; any reply that engages resets it.
  state.progress.drift = turn.on_topic ? 0 : state.progress.drift + 1;
  if (!turn.on_topic) ui.logSys(`off-topic reply (${state.progress.drift} in a row)`, "warn");
  for (const [n, answer] of Object.entries(turn.learned)) {
    ui.logSys(`checklist ${n} ✓ ${answer}`);
  }
  ui.renderChecklist(state.checklist, state.progress.learned);
  ui.setConduct(state.progress.incidents);
}

const END_REASONS = {
  complete: "checklist complete",
  declined: "candidate not interested",
  later: "not a good time, or the candidate wouldn't engage",
  conduct: "ended for the caller's conduct",
};

// After the goodbye has been spoken: a beat of silence, then the line drops,
// the way a real call ends — not mid-word, and not hanging open.
function hangUp(reason) {
  const done = Object.keys(state.progress.learned).length;
  ui.logSys(`call ending: ${END_REASONS[reason] ?? reason}`);
  setTimeout(() => {
    if (!state.running) return;
    stop();
    ui.alert(`Call ended — ${END_REASONS[reason] ?? reason}. `
           + `Checklist ${done}/${state.checklist.length}.`,
             reason === "conduct" ? "warn" : "ok");
  }, 700);
}

// Whisper runs one transcription at a time, in the order things were said, so
// two utterances close together reach the history in the right order.
let transcribing = Promise.resolve();
function transcribeInOrder(samples, seconds) {
  const result = transcribing.then(() => stt.transcribe(samples, seconds));
  transcribing = result.catch(() => {});
  return result;
}

// What the candidate said is kept even when the turn it arrived in is
// superseded — they said it. Consecutive pieces of one answer (split by a
// pause, or by a reply that was dropped) are joined into a single message.
function rememberCandidate(text) {
  const last = state.history[state.history.length - 1];
  if (last?.role === "user") last.content += ` ${text}`;
  else state.history.push({ role: "user", content: text });
  ui.addTurn("user", text);
}

const awaitingReply = () => state.history[state.history.length - 1]?.role === "user";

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
  return createVAD({ onSpeechRealStart, onSpeechEnd, onMisfire, ...thresholdsFor(ui.sensitivity()) });
}

/* ---------- speech output ---------- */

async function say(text, onStart) {
  state.speaking = true;
  try {
    await tts.speak(text, { engine: ui.ttsEngine(), onStart });
  } catch (error) {
    ui.alert(`Speech failed: ${error.message}`, "fail");
    ui.logSys(`speech failed: ${error.message}`, "fail");
  } finally {
    state.speaking = false;
  }
}

/* ---------- one turn ---------- */

async function handleUtterance(samples, seconds) {
  const mine = ++state.floor;
  const stale = () => mine !== state.floor || !state.running;
  ui.setStatus("thinking", "thinking");

  // The clock starts where the candidate stopped talking, because the gap they
  // actually experience runs from there to the first sound of the reply.
  const spokeAt = performance.now();
  const ms = (since) => Math.round(performance.now() - since);

  try {
    const text = await transcribeInOrder(samples, seconds);
    if (text) rememberCandidate(text);
    else ui.logSys(`no speech in ${seconds.toFixed(1)}s of audio`, "warn");
    if (stale()) return; // they kept talking; the newer turn answers it all

    // Nothing usable this time, but an earlier piece of the answer may still
    // be waiting — its turn stood down for this one, so this one replies.
    if (!awaitingReply()) return;
    const sttMs = ms(spokeAt);
    ui.logSys(`→ llm (${state.history.length} msgs): "${text ?? "(continuing)"}"`);

    const askedAt = performance.now();
    const turn = await brain.reply(
      state.history, ui.selectedModel(), state.call, state.progress);
    const llmMs = ms(askedAt);
    // What they said still counts toward the checklist even if the reply is
    // dropped — but the conduct tally only on a reply that is used, or one
    // insult answered twice would count twice.
    if (stale()) {
      // Never spoken, so never remembered: the model must not think it said it.
      Object.assign(state.progress.learned, turn.learned);
      ui.renderChecklist(state.checklist, state.progress.learned);
      ui.logSys("reply dropped — the candidate was still talking", "warn");
      return;
    }
    record(turn);
    const reply = turn.reply;
    state.history.push({ role: "assistant", content: unmarked(reply) });
    ui.addTurn("agent", unmarked(reply));
    ui.logSys(`← llm: "${reply}"`);

    const ending = turn.end_call !== "no";
    if (turn.end_call === "conduct") state.closing = true;
    ui.setStatus("speaking", ending ? "closing" : "speaking");
    const sentAt = performance.now();
    // Logged from inside the callback so tts is time-to-first-sound, not the
    // length of the reply. A barge-in before playback means no line at all.
    await say(reply, () => ui.logSys(
      `stt ${sttMs}ms · llm ${llmMs}ms · tts ${ms(sentAt)}ms `
      + `· end to end ${ms(spokeAt)}ms`));
    // A goodbye they talked over ("wait, one more thing") keeps the call open;
    // a conduct ending doesn't, since the closing line can't be interrupted.
    if (ending && (turn.end_call === "conduct" || !stale())) hangUp(turn.end_call);
  } catch (error) {
    if (!stale()) {
      ui.alert(`Something went wrong on that turn: ${error.message}`, "fail");
      ui.logSys(`turn failed: ${error.message}`, "fail");
    }
  } finally {
    // Only the turn that owns the floor gets to say what's happening now.
    if (!stale()) ui.setStatus("listening", "listening");
  }
}

/* ---------- VAD callbacks ---------- */

// Barge-in waits for real speech (minSpeechMs of it), not the first loud
// frame: a cough, a click or the agent's own voice leaking back through the
// speakers would otherwise cut the reply off and leave the line silent.
function onSpeechRealStart() {
  if (!state.running || state.closing) return;
  // The candidate has the floor: any reply still on its way is now stale, so
  // it won't be spoken over them. Their next utterance gets the answer.
  state.floor += 1;
  if (state.speaking) {
    tts.stop();
    state.speaking = false;
    ui.logSys("interrupted");
  }
  ui.setStatus("listening", "listening");
}

function onSpeechEnd(audio) {
  if (!state.running || state.closing) return;
  handleUtterance(audio, durationOf(audio));
}

function onMisfire() {
  ui.logSys("ignored a blip (too short)", "warn");
}

/* ---------- checks + model ---------- */

async function runChecks() {
  // Checks never read the DOM themselves, so anything they need to know about
  // the current configuration is handed to them here.
  const context = { ttsEngine: ui.ttsEngine() };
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

  const audio = tts.prepareAudio(); // unlock WebAudio within the click gesture
  ui.setInitiate("busy");
  state.call = ui.callDetails();
  state.history = []; // a second call starts a fresh conversation
  ui.clearConversation(); // ...and a transcript that matches what it remembers
  state.checklist = checklistOf(state.call);
  state.progress = { learned: {}, incidents: 0, drift: 0 };
  state.closing = false;
  ui.renderChecklist(state.checklist, state.progress.learned);
  ui.setConduct(0);

  ui.setStatus("checking", "checking your setup");
  const failures = await runChecks();
  if (failures.length) {
    ui.alert(`Can't start — ${failures.map((f) => f.name).join(", ")} failed. `
           + "Check microphone permissions, then try again.", "fail");
    return reset();
  }

  ui.setStatus("loading", "loading speech model");
  try {
    if (!stt.isLoaded()) {
      await stt.load({ useWebGPU: state.webGPU, onProgress: onModelProgress });
      ui.setStatus("loading", "warming up the speech model");
      const warmedAt = performance.now();
      await stt.warmUp();
      ui.logSys(`speech model warmed in ${Math.round(performance.now() - warmedAt)}ms`);
    }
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
  // The line "opens" just before the greeting, so the room is already there
  // when the first word arrives.
  ambience.setLevel(ui.ambience());
  ambience.start(audio);

  // The agent opens the call. A failure here is fatal — without the model
  // there is no conversation to hold — so it stops now rather than greeting
  // and then falling over on the candidate's first answer.
  ui.setStatus("thinking", "connecting");
  const mine = state.floor;
  let opening;
  try {
    opening = (await brain.reply([{ role: "user", content: CONNECTED }],
      ui.selectedModel(), state.call, state.progress)).reply;
  } catch (error) {
    if (!state.running) return; // ended while connecting; nothing to report
    ui.alert(`Couldn't reach the model: ${error.message}`, "fail");
    ui.logSys(`opening failed: ${error.message}`, "fail");
    return stop();
  }
  // Ended while connecting — or the candidate spoke first ("Hello?"), and
  // their turn is already being answered; a greeting now would talk over it.
  if (!state.running || mine !== state.floor) return;

  state.history.push({ role: "assistant", content: unmarked(opening) });
  ui.addTurn("agent", unmarked(opening));
  ui.setStatus("speaking", "speaking");
  const openedAt = performance.now();
  await say(opening, () => ui.logSys(
    `tts ${Math.round(performance.now() - openedAt)}ms (opening)`));
  if (state.running) ui.setStatus("listening", "listening");
}

function stop() {
  state.vad?.pause();
  tts.stop();
  state.floor += 1; // whatever reply is still on its way must not be spoken
  ambience.stop();
  state.running = false;
  state.speaking = false;
  state.muted = false;
  state.closing = false;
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

// The form starts from the server's defaults rather than values written into
// the page, so there is one copy of them and it sits next to the prompt they
// fill in. If the fetch fails the form stays empty and the server substitutes
// the same defaults anyway — the call still runs.
async function loadCallDefaults() {
  try {
    const response = await fetch("/api/call");
    if (response.ok) {
      defaults = await response.json();
      ui.fillCall(defaults);
    }
  } catch (error) {
    ui.logSys(`couldn't load call defaults: ${error.message}`, "warn");
  }
}

ui.onInitiate(initiate);
ui.onEndCall(stop);
ui.onMute(toggleMute);
ui.onSensitivity(onSensitivityChange);
ui.onAmbience((value) => ambience.setLevel(value)); // live, mid-call
ui.setStatus("idle", "idle");
ui.fillModels(MODELS, MODELS[0].id);
loadCallDefaults();
