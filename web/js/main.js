/**
 * Entry point. Runs the readiness checks, loads the speech model, and turns
 * held-down speech into text.
 *
 * Order matters in one place: the microphone permission check has to come
 * before the device checks, because device labels stay blank until access has
 * been granted. That ordering lives in the CHECKS array rather than here.
 */

import { CHECKS, STATUS } from "./checks.js";
import { createRecorder, durationOf } from "./audio.js";
import * as stt from "./stt.js";
import * as tts from "./tts.js";
import * as ui from "./ui.js";

/** Maps a check result to how it should read in the log. */
const RESULT_TEXT = {
  [STATUS.PASS]: ["ok", "ok"],
  [STATUS.FAIL]: ["FAILED", "fail"],
  [STATUS.WARN]: ["warn", "warn"],
};

const state = {
  webGPU: false,
  recorder: null,
  meterFrame: null,
  voices: [],
};

/* ---------- speech output ---------- */

/** The voice object currently chosen in the picker. */
function currentVoice() {
  return state.voices.find((v) => v.name === ui.selectedVoice()) ?? null;
}

async function say(text) {
  try {
    await tts.speak(text, { voice: currentVoice() });
  } catch (error) {
    ui.log(`speech failed: ${error.message}`, "fail");
  }
}

/* ---------- readiness ---------- */

async function runChecks() {
  ui.setRunEnabled(false);
  ui.log("running checks");

  // Shared between checks: the microphone stream and the cached device list.
  const context = {};
  let failed = 0;

  for (const check of CHECKS) {
    let result;
    try {
      result = await check.run(context);
    } catch (error) {
      // A check throwing is a bug in the check, not a fact about the machine.
      result = { status: STATUS.FAIL, detail: error.message, notes: [] };
    }

    const [text, kind] = RESULT_TEXT[result.status] ?? ["?", ""];
    ui.logResult(check.name, result.detail ? `${text} (${result.detail})` : text, kind);

    // Only surface the explanatory notes when something went wrong — on a
    // clean run they are noise.
    if (result.status !== STATUS.PASS) {
      result.notes?.forEach(({ message, kind: k }) => ui.log(`  ${message}`, k));
    }

    if (check.id === "webgpu") state.webGPU = result.status === STATUS.PASS;
    if (result.status === STATUS.FAIL && !check.optional) failed += 1;
  }

  releaseMicrophone(context);

  const required = CHECKS.filter((c) => !c.optional).length;
  if (failed) {
    ui.log(`not ready — ${failed} of ${required} required checks failed`, "fail");
  } else {
    ui.log(`ready — ${required}/${required} required checks passed`, "ok");
    // Downloading tens of megabytes only makes sense once the machine has
    // proved it can use the result.
    if (!stt.isLoaded()) ui.setLoadEnabled(true);
  }

  ui.setRunEnabled(true);
}

/**
 * Holding the stream open after the checks would leave the browser's recording
 * indicator lit for no reason, which reads as a bug.
 */
function releaseMicrophone(context) {
  context.micStream?.getTracks().forEach((track) => track.stop());
}

/* ---------- model ---------- */

async function loadModel() {
  ui.setLoadEnabled(false);
  ui.log(`loading ${stt.modelName} — downloaded once, then cached`);

  const startedAt = performance.now();
  let currentFile = null;

  try {
    const { backend } = await stt.load({
      useWebGPU: state.webGPU,
      onProgress(report) {
        if (report.status !== "progress" || !report.file) return;
        const line = `  ${report.file} ${Math.round(report.progress ?? 0)}%`;
        // One line per file, rewritten as it fills, rather than hundreds of
        // near-identical entries.
        if (report.file === currentFile) ui.replaceLast(line);
        else { ui.log(line); currentFile = report.file; }
      },
    });

    const seconds = ((performance.now() - startedAt) / 1000).toFixed(1);
    ui.log(`model ready on ${backend} in ${seconds}s`, "ok");
    ui.log("hold the button or the spacebar and speak");
    ui.setTalkEnabled(true);
  } catch (error) {
    ui.log(`could not load the model: ${error.message}`, "fail");
    ui.setLoadEnabled(true);
  }
}

/* ---------- talking ---------- */

async function startTalking() {
  try {
    if (!state.recorder) state.recorder = await createRecorder();
    state.recorder.start();
    ui.setRecording(true);
    meterLoop();
  } catch (error) {
    ui.log(`could not start recording: ${error.message}`, "fail");
  }
}

async function stopTalking() {
  if (!state.recorder) return;

  cancelAnimationFrame(state.meterFrame);
  ui.resetLevel();
  ui.setRecording(false);
  ui.setTalkEnabled(false);

  let transcript = null;
  try {
    const samples = await state.recorder.stop();
    if (!samples) {
      ui.log("nothing recorded", "warn");
      return;
    }

    const seconds = durationOf(samples);
    const startedAt = performance.now();
    const text = await stt.transcribe(samples, seconds);
    const elapsed = Math.round(performance.now() - startedAt);

    if (!text) {
      ui.log(`no speech in ${seconds.toFixed(1)}s of audio`, "warn");
      return;
    }

    ui.log(`> ${text}`, "said");
    ui.log(`  ${seconds.toFixed(1)}s audio, transcribed in ${elapsed}ms`);
    transcript = text;
  } catch (error) {
    ui.log(`transcription failed: ${error.message}`, "fail");
  } finally {
    ui.setTalkEnabled(true);
  }

  // Speak the transcript straight back. This is a stand-in: next commit, a
  // reply from the model goes here instead of the candidate's own words.
  if (transcript) {
    ui.log("  (echo — the brain slots in here next)");
    say(transcript);
  }
}

function meterLoop() {
  const tick = () => {
    ui.setLevel(state.recorder.level());
    state.meterFrame = requestAnimationFrame(tick);
  };
  tick();
}

/* ---------- wiring ---------- */

ui.resetLevel();
ui.onRun(runChecks);
ui.onLoad(loadModel);
ui.onTalk({ onStart: startTalking, onStop: stopTalking });

// Speech output needs no microphone and no model, so it is wired up and usable
// from the moment the page loads.
ui.onSay(() => { const text = ui.sayText(); if (text) say(text); });
ui.onSayText(() => { const text = ui.sayText(); if (text) say(text); });

tts.listVoices().then((voices) => {
  state.voices = voices;
  if (!voices.length) {
    ui.log("no speech-synthesis voices are installed on this machine", "warn");
    return;
  }
  ui.fillVoices(voices, tts.pickDefault(voices)?.name);
});

// The permission prompt has to originate from a click: browsers ignore or
// auto-reject a request made during page load.
ui.log("press [check] to begin — the microphone prompt needs a click");
