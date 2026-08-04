/**
 * Everything that touches the DOM.
 *
 * The whole interface is one log stream plus three buttons, so this stays
 * small and checks.js, audio.js and stt.js never mention markup.
 */

const METER_WIDTH = 20;
const ACTIVE_LEVEL = 0.02;

/** Width the check name is padded to, so results line up in a column. */
const LABEL_WIDTH = 42;

const el = {
  log: document.getElementById("log"),
  meter: document.getElementById("meter"),
  run: document.getElementById("run-checks"),
  load: document.getElementById("load-model"),
  talk: document.getElementById("talk"),
};

export function log(message, kind = "") {
  const line = document.createElement("div");
  if (kind) line.dataset.kind = kind;

  const time = document.createElement("time");
  time.textContent = new Date().toTimeString().slice(0, 8);

  line.append(time, document.createTextNode(message));
  el.log.append(line);
  window.scrollTo(0, document.body.scrollHeight);
}

/** Rewrites the last line — used for download progress. */
export function replaceLast(message, kind = "") {
  const last = el.log.lastElementChild;
  if (!last) return log(message, kind);
  if (kind) last.dataset.kind = kind;
  last.lastChild.textContent = message;
}

/** `name .................... result` on one line. */
export function logResult(name, result, kind) {
  log(`${name} ${".".repeat(Math.max(2, LABEL_WIDTH - name.length))} ${result}`, kind);
}

export function setLevel(level) {
  // Square root: loudness is perceived logarithmically, and a linear bar sits
  // almost motionless at normal speaking volume.
  const filled = Math.round(Math.min(1, Math.sqrt(level) * 1.6) * METER_WIDTH);
  el.meter.textContent = `[${"#".repeat(filled)}${" ".repeat(METER_WIDTH - filled)}]`;
  el.meter.dataset.active = String(level > ACTIVE_LEVEL);
}

export function resetLevel() {
  el.meter.textContent = `[${" ".repeat(METER_WIDTH)}]`;
  el.meter.dataset.active = "false";
}

export const setRunEnabled = (on) => { el.run.disabled = !on; };
export const setLoadEnabled = (on) => { el.load.disabled = !on; };
export const setTalkEnabled = (on) => { el.talk.disabled = !on; };

export function setRecording(on) {
  el.talk.dataset.recording = String(on);
  el.talk.textContent = on ? "listening — release" : "hold to talk";
}

export const onRun = (fn) => el.run.addEventListener("click", fn);
export const onLoad = (fn) => el.load.addEventListener("click", fn);

/**
 * Hold-to-talk, from a mouse, a finger, or the spacebar.
 *
 * pointerup is bound to the window rather than the button because a drag that
 * ends outside it would otherwise never stop the recording — leaving the
 * microphone live with nothing on screen saying so.
 */
export function onTalk({ onStart, onStop }) {
  let holding = false;

  const begin = (event) => {
    if (holding || el.talk.disabled) return;
    event.preventDefault();
    holding = true;
    onStart();
  };
  const end = () => {
    if (!holding) return;
    holding = false;
    onStop();
  };

  el.talk.addEventListener("pointerdown", begin);
  window.addEventListener("pointerup", end);
  window.addEventListener("pointercancel", end);
  window.addEventListener("keydown", (e) => {
    if (e.code === "Space" && !e.repeat) begin(e);
  });
  window.addEventListener("keyup", (e) => {
    if (e.code === "Space") end();
  });
}
