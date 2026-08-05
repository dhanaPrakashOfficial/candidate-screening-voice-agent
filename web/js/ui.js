// Everything that touches the DOM. Three surfaces: the conversation (the point),
// a tight collapsible system log, and prominent alerts for anything wrong.

const el = {
  initiate: document.getElementById("initiate"),
  voice: document.getElementById("voice"),
  status: document.getElementById("status"),
  statusLabel: document.getElementById("status-label"),
  conversation: document.getElementById("conversation"),
  log: document.getElementById("log"),
  alerts: document.getElementById("alerts"),
};

/* ---------- config ---------- */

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
export const onInitiate = (fn) => el.initiate.addEventListener("click", fn);

/** mode: "idle" | "busy" | "active" */
export function setInitiate(mode) {
  el.initiate.dataset.busy = String(mode === "busy");
  el.initiate.disabled = mode === "busy";
  el.initiate.textContent = mode === "active" ? "Stop" : "Initiate";
}

export function setStatus(stateName, label) {
  el.status.dataset.state = stateName;
  el.statusLabel.textContent = label;
}

/* ---------- conversation ---------- */

export function addTurn(role, text) {
  const turn = document.createElement("div");
  turn.className = `turn turn--${role}`;
  turn.textContent = text;
  el.conversation.append(turn);
  el.conversation.scrollTop = el.conversation.scrollHeight;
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
