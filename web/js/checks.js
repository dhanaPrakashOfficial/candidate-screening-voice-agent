// Readiness checks. Each is a plain object with a run() that returns
//   { status, detail, notes }
// and never touches the DOM — ui.js renders, so the list stays reorderable.

// Mirrors the [data-status] selectors in css/main.css.
export const STATUS = Object.freeze({
  PASS: "pass",
  FAIL: "fail",
  WARN: "warn",
  BUSY: "busy",
});

const note = (message, kind = "") => ({ message, kind });

// Cached on the shared context so two checks don't enumerate devices twice.
async function getDevices(context) {
  if (!context.devices) {
    context.devices = await navigator.mediaDevices.enumerateDevices();
  }
  return context.devices;
}

// Chrome populates voices asynchronously — getVoices() is empty on first call.
function loadVoices(timeoutMs = 1500) {
  return new Promise((resolve) => {
    const existing = speechSynthesis.getVoices();
    if (existing.length) {
      resolve(existing);
      return;
    }
    const finish = () => {
      clearTimeout(timer);
      resolve(speechSynthesis.getVoices());
    };
    const timer = setTimeout(finish, timeoutMs);
    speechSynthesis.addEventListener("voiceschanged", finish, { once: true });
  });
}

export const CHECKS = [
  {
    id: "page-served",
    name: "Page served over HTTP",
    run() {
      const scheme = location.protocol.replace(":", "");
      if (scheme === "http" || scheme === "https") {
        return { status: STATUS.PASS, detail: scheme,
                 notes: [note(`page served over ${scheme}`, "pass")] };
      }
      return {
        status: STATUS.FAIL,
        detail: "opened as a file",
        notes: [note("page was opened directly from disk — run `python "
                   + "serve.py` and open http://localhost:8000 instead", "fail")],
      };
    },
  },

  {
    id: "secure-context",
    name: "Secure context",
    // getUserMedia is absent outside a secure context, with an unhelpful error.
    run() {
      return window.isSecureContext
        ? { status: STATUS.PASS, detail: "yes",
            notes: [note("secure context confirmed", "pass")] }
        : { status: STATUS.FAIL, detail: "no",
            notes: [note("not a secure context — the microphone API is "
                       + "unavailable here", "fail")] };
    },
  },

  {
    id: "microphone-permission",
    name: "Microphone permission",
    busyDetail: "asking…",
    async run(context) {
      if (!navigator.mediaDevices?.getUserMedia) {
        return { status: STATUS.FAIL, detail: "API unavailable",
                 notes: [note("this browser has no getUserMedia", "fail")] };
      }
      try {
        context.micStream = await navigator.mediaDevices.getUserMedia({ audio: true });
        return { status: STATUS.PASS, detail: "granted",
                 notes: [note("microphone access granted", "pass")] };
      } catch (error) {
        const reasons = {
          NotAllowedError: "denied",
          NotFoundError: "no microphone",
          NotReadableError: "device in use",
        };
        return {
          status: STATUS.FAIL,
          detail: reasons[error.name] ?? error.name,
          notes: [note(`microphone request failed: ${error.name} — `
                     + `${error.message}`, "fail")],
        };
      }
    },
  },

  {
    id: "input-device",
    name: "Input device",
    // After the permission check: device labels are blank until access is granted.
    async run(context) {
      try {
        const inputs = (await getDevices(context))
          .filter((device) => device.kind === "audioinput");

        if (!inputs.length) {
          return { status: STATUS.FAIL, detail: "none found",
                   notes: [note("no audio input device found", "fail")] };
        }

        const label = inputs[0].label || "unnamed device";
        const extra = inputs.length > 1 ? ` (+${inputs.length - 1} more)` : "";
        return {
          status: STATUS.PASS,
          detail: inputs[0].label || `${inputs.length} device(s)`,
          notes: [note(`input: ${label}${extra}`, "pass")],
        };
      } catch (error) {
        return { status: STATUS.FAIL, detail: "enumeration failed",
                 notes: [note(`could not list devices: ${error.message}`, "fail")] };
      }
    },
  },

  {
    id: "audio-output",
    name: "Audio output",
    optional: true,
    // Firefox does not enumerate audiooutput, so an empty list isn't a failure.
    async run(context) {
      try {
        const outputs = (await getDevices(context))
          .filter((device) => device.kind === "audiooutput");

        if (!outputs.length) {
          return {
            status: STATUS.WARN,
            detail: "not enumerable",
            notes: [note("audio outputs are not listed by this browser — normal "
                       + "in Firefox, and playback will still work", "warn")],
          };
        }
        return {
          status: STATUS.PASS,
          detail: outputs[0].label || `${outputs.length} device(s)`,
          notes: [note(`output: ${outputs[0].label || "unnamed device"}`, "pass")],
        };
      } catch (error) {
        return { status: STATUS.WARN, detail: "enumeration failed",
                 notes: [note(`could not list outputs: ${error.message}`, "warn")] };
      }
    },
  },

  {
    id: "web-audio",
    name: "Web Audio",
    run() {
      const AudioContextClass = window.AudioContext || window.webkitAudioContext;
      if (!AudioContextClass) {
        return { status: STATUS.FAIL, detail: "unavailable",
                 notes: [note("Web Audio is unavailable — level metering and "
                            + "playback both need it", "fail")] };
      }
      const context = new AudioContextClass();
      const { sampleRate } = context;
      context.close();
      return { status: STATUS.PASS, detail: `${sampleRate} Hz`,
               notes: [note(`Web Audio ready at ${sampleRate} Hz`, "pass")] };
    },
  },

  {
    id: "speech-synthesis",
    name: "Speech synthesis",
    busyDetail: "loading voices…",
    async run() {
      if (!("speechSynthesis" in window)) {
        return { status: STATUS.FAIL, detail: "unavailable",
                 notes: [note("no speech synthesis in this browser", "fail")] };
      }
      const voices = await loadVoices();
      if (!voices.length) {
        return { status: STATUS.FAIL, detail: "no voices",
                 notes: [note("speech synthesis exists but no voices are "
                            + "installed", "fail")] };
      }
      return { status: STATUS.PASS, detail: `${voices.length} voices`,
               notes: [note(`speech synthesis ready — ${voices.length} voices `
                          + "installed", "pass")] };
    },
  },

  {
    id: "cloud-voice",
    name: "Cloud voice",
    // Only blocks the call when Fish Audio is the selected engine; otherwise a
    // missing key is just something to mention. context.ttsEngine says which.
    async run(context) {
      const wanted = context.ttsEngine === "fish";
      const softly = wanted ? STATUS.FAIL : STATUS.WARN;
      const kind = wanted ? "fail" : "warn";

      let health;
      try {
        const response = await fetch("/api/health");
        if (!response.ok) throw new Error(`server returned ${response.status}`);
        health = await response.json();
      } catch (error) {
        return { status: softly, detail: "server unreachable",
                 notes: [note(`could not ask the server which keys it has: `
                            + `${error.message}`, kind)] };
      }

      if (health.tts && !health.voice) {
        // The call still works, but every reply comes back in a different
        // voice — worth saying before the call rather than after.
        return {
          status: STATUS.WARN,
          detail: "no voice pinned",
          notes: [note("no FISH_VOICE_REF_ID is set — each reply will be spoken "
                     + "by a different randomly chosen speaker", "warn")],
        };
      }
      if (health.tts) {
        return { status: STATUS.PASS, detail: "key and voice set",
                 notes: [note("cloud voice ready, with a pinned speaker", "pass")] };
      }
      return {
        status: softly,
        detail: "no key",
        notes: [note("FISH_API_KEY is not set on the server — set it and "
                   + "restart, or choose the system voice instead", kind)],
      };
    },
  },

  {
    id: "webgpu",
    name: "WebGPU",
    optional: true,
    // Optional: speech recognition falls back to WASM without it, just slower.
    async run() {
      if (!("gpu" in navigator)) {
        return { status: STATUS.WARN, detail: "unsupported",
                 notes: [note("no WebGPU in this browser — local models will "
                            + "run on WASM instead", "warn")] };
      }
      try {
        const adapter = await navigator.gpu.requestAdapter();
        if (!adapter) {
          return { status: STATUS.WARN, detail: "no adapter",
                   notes: [note("WebGPU present but no adapter — will fall back "
                              + "to WASM", "warn")] };
        }
        return { status: STATUS.PASS, detail: adapter.info?.vendor || "available",
                 notes: [note("WebGPU available — local models will run faster",
                              "pass")] };
      } catch (error) {
        return { status: STATUS.WARN, detail: "unavailable",
                 notes: [note(`WebGPU could not start (${error.message}) — will `
                            + "fall back to WASM", "warn")] };
      }
    },
  },
];
