// Everything that touches the DOM. Three surfaces: the conversation (the point),
// a tight collapsible system log, and prominent alerts for anything wrong.

const el = {
  initiate: document.getElementById("initiate"),
  endCall: document.getElementById("end-call"),
  mute: document.getElementById("mute"),
  ttsEngine: document.getElementById("tts-engine"),
  model: document.getElementById("model"),
  sensitivity: document.getElementById("sensitivity"),
  sensitivityVal: document.getElementById("sensitivity-val"),
  ambience: document.getElementById("ambience"),
  ambienceVal: document.getElementById("ambience-val"),
  status: document.getElementById("status"),
  statusLabel: document.getElementById("status-label"),
  conversation: document.getElementById("conversation"),
  log: document.getElementById("log"),
  alerts: document.getElementById("alerts"),
};

// The scenario fields, keyed as the server names them. Underscores here,
// hyphens in the markup — the id is derived rather than listed twice.
const CALL_FIELDS = ["recruiter", "company", "role", "role_brief",
                     "candidate", "candidate_brief", "checklist"];
const callField = Object.fromEntries(CALL_FIELDS.map((key) =>
  [key, document.getElementById(key.replaceAll("_", "-"))]));

/* ---------- config ---------- */

export const ttsEngine = () => el.ttsEngine.value; // "system" | "fish"
export const selectedModel = () => el.model.value;
export const sensitivity = () => Number(el.sensitivity.value);
export const ambience = () => Number(el.ambience.value);

export function onAmbience(fn) {
  el.ambience.addEventListener("input", () => {
    el.ambienceVal.textContent = el.ambience.value;
    fn(Number(el.ambience.value));
  });
}

export function fillModels(models, defaultId) {
  el.model.replaceChildren(...models.map((m) => {
    const option = document.createElement("option");
    option.value = m.id;
    option.textContent = m.label;
    if (m.id === defaultId) option.selected = true;
    return option;
  }));
}

/* ---------- the call ---------- */

// Blank fields are left blank rather than guessed at: the server fills them
// from the same defaults this form was loaded with.
export const callDetails = () => Object.fromEntries(
  CALL_FIELDS.map((key) => [key, callField[key].value.trim()]));

export function fillCall(values) {
  for (const key of CALL_FIELDS) {
    if (typeof values?.[key] === "string") callField[key].value = values[key];
  }
}

export const onInitiate = (fn) => el.initiate.addEventListener("click", fn);
export const onEndCall = (fn) => el.endCall.addEventListener("click", fn);
export const onMute = (fn) => el.mute.addEventListener("click", fn);

export function onSensitivity(fn) {
  el.sensitivity.addEventListener("input", () => {
    el.sensitivityVal.textContent = el.sensitivity.value;
    fn(Number(el.sensitivity.value));
  });
}

/** mode: "idle" | "busy" | "active" */
export function setInitiate(mode) {
  el.initiate.dataset.busy = String(mode === "busy");
  el.initiate.disabled = mode !== "idle"; // disabled while busy or in a call
  el.initiate.textContent = "Initiate";
}

// End call + Mute only make sense during a call.
export function setCallActive(active) {
  el.endCall.disabled = !active;
  el.mute.disabled = !active;
  // The scenario is locked while the call runs. It goes up with every turn, so
  // an edit mid-call would rename the candidate between one reply and the next.
  for (const field of Object.values(callField)) field.disabled = active;
  if (!active) setMuted(false);
}

export function setMuted(muted) {
  el.mute.dataset.on = String(muted);
  el.mute.textContent = muted ? "Unmute" : "Mute";
}

export function setStatus(stateName, label) {
  el.status.dataset.state = stateName;
  el.statusLabel.textContent = label;
}

/* ---------- conversation ---------- */

export const clearConversation = () => el.conversation.replaceChildren();

export function addTurn(role, text) {
  const turn = document.createElement("div");
  turn.className = `turn turn--${role}`;
  turn.textContent = text;
  el.conversation.append(turn);
  el.conversation.scrollTop = el.conversation.scrollHeight;
}

/* ---------- checklist ---------- */

const checklistEl = document.getElementById("checklist-progress");
const checklistCount = document.getElementById("checklist-count");
const conductEl = document.getElementById("conduct");

// items: the checklist lines; learned: {"1": "answer"} keyed by 1-based number.
export function renderChecklist(items, learned = {}) {
  checklistEl.replaceChildren(...items.map((item, i) => {
    const answer = learned[String(i + 1)];
    const row = document.createElement("li");
    row.className = "checklist__item";
    row.dataset.done = String(Boolean(answer));
    const label = document.createElement("span");
    label.className = "checklist__label";
    label.textContent = item;
    row.append(label);
    if (answer) {
      const value = document.createElement("span");
      value.className = "checklist__answer";
      value.textContent = answer;
      row.append(value);
    }
    return row;
  }));
  const done = items.filter((_, i) => learned[String(i + 1)]).length;
  checklistCount.textContent = items.length ? `${done} / ${items.length}` : "";
}

export function setConduct(incidents) {
  conductEl.hidden = incidents === 0;
  conductEl.textContent = `Abusive turns this call: ${incidents}`;
}

/* ---------- system log ---------- */

export function logSys(message, kind = "") {
  const line = document.createElement("div");
  if (kind) line.dataset.kind = kind;
  line.textContent = `${new Date().toTimeString().slice(0, 8)}  ${message}`;
  el.log.append(line);
  el.log.scrollTop = el.log.scrollHeight;
}

/* ---------- alerts ---------- */

// kind: "fail" | "warn" | "ok". Failures stay until dismissed; the rest fade.
export function alert(message, kind = "fail") {
  const box = document.createElement("div");
  box.className = `alert alert--${kind}`;

  const msg = document.createElement("span");
  msg.className = "alert__msg";
  msg.textContent = message;

  const close = document.createElement("button");
  close.className = "alert__x";
  close.textContent = "×";
  close.setAttribute("aria-label", "dismiss");
  close.addEventListener("click", () => box.remove());

  box.append(msg, close);
  el.alerts.append(box);

  if (kind !== "fail") setTimeout(() => box.remove(), 4000);
}
