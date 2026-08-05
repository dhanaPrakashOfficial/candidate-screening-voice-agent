// Entry point: runs the checks, loads the model, and drives the talk loop.

import { CHECKS, STATUS } from "./checks.js";
import { createRecorder, durationOf } from "./audio.js";
import * as stt from "./stt.js";
import * as tts from "./tts.js";
import * as brain from "./brain.js";
import * as ui from "./ui.js";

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
  history: [], // the running conversation, as { role, content } turns
};

/* ---------- speech output ---------- */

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

  const context = {}; // shared across checks: mic stream + cached device list
  let failed = 0;

  for (const check of CHECKS) {
    let result;
    try {
      result = await check.run(context);
    } catch (error) {
      result = { status: STATUS.FAIL, detail: error.message, notes: [] };
    }

    const [text, kind] = RESULT_TEXT[result.status] ?? ["?", ""];
    ui.logResult(check.name, result.detail ? `${text} (${result.detail})` : text, kind);

    // Notes only add value when something failed.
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
    if (!stt.isLoaded()) ui.setLoadEnabled(true);
  }

  ui.setRunEnabled(true);
}

// A held-open stream leaves the browser's recording indicator lit for no reason.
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
        // One line per file, rewritten as it fills.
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

  // Send the turn to the brain, then speak the reply. Talk stays disabled until
  // the reply is back so a second turn can't start mid-answer.
  if (transcript) {
    state.history.push({ role: "user", content: transcript });
    ui.setTalkEnabled(false);

    try {
      const startedAt = performance.now();
      const reply = await brain.reply(state.history);
      const elapsed = Math.round(performance.now() - startedAt);

      state.history.push({ role: "assistant", content: reply });
      ui.log(`< ${reply}`, "reply");
      ui.log(`  replied in ${elapsed}ms`);
      await say(reply);
    } catch (error) {
      ui.log(`brain failed: ${error.message}`, "fail");
    } finally {
      ui.setTalkEnabled(true);
    }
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

// Speech output needs no mic and no model, so it works from page load.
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

// The permission prompt must come from a click — browsers reject one made on load.
ui.log("press [check] to begin — the microphone prompt needs a click");
