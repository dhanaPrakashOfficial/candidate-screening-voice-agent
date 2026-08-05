// Everything that touches the DOM. Keeps the other modules free of markup.

const METER_WIDTH = 20;
const ACTIVE_LEVEL = 0.02;
const LABEL_WIDTH = 42; // check names pad to this so results line up

const el = {
  log: document.getElementById("log"),
  meter: document.getElementById("meter"),
  run: document.getElementById("run-checks"),
  load: document.getElementById("load-model"),
  talk: document.getElementById("talk"),
  listen: document.getElementById("listen"),
  voice: document.getElementById("voice"),
  sayText: document.getElementById("say-text"),
  say: document.getElementById("say"),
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

// Rewrites the last line — used for download progress.
export function replaceLast(message, kind = "") {
  const last = el.log.lastElementChild;
  if (!last) return log(message, kind);
  if (kind) last.dataset.kind = kind;
  last.lastChild.textContent = message;
}

export function logResult(name, result, kind) {
  log(`${name} ${".".repeat(Math.max(2, LABEL_WIDTH - name.length))} ${result}`, kind);
}

export function setLevel(level) {
  // sqrt: loudness is perceived logarithmically, so a linear bar barely moves.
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
export const onListen = (fn) => el.listen.addEventListener("click", fn);

export function setListening(on, label = "") {
  el.listen.dataset.on = String(on);
  el.listen.textContent = on ? `listening${label ? ` — ${label}` : ""}` : "listen";
}

/* ---------- speech output ---------- */

export function fillVoices(voices, defaultName) {
  el.voice.replaceChildren(...voices.map((v) => {
    const option = document.createElement("option");
    option.value = v.name;
    option.textContent = `${v.name} (${v.lang})`;
    if (v.name === defaultName) option.selected = true;
    return option;
  }));
}

export const selectedVoice = () => el.voice.value;
export const sayText = () => el.sayText.value.trim();
export const onSay = (fn) => el.say.addEventListener("click", fn);

export function onSayText(fn) {
  el.sayText.addEventListener("keydown", (event) => {
    if (event.key === "Enter") fn();
  });
}

// pointerup is bound to the window, not the button: a drag that ends off the
// button must still stop recording, or the mic stays live with nothing shown.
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
