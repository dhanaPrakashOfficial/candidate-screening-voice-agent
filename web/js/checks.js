/**
 * Readiness checks.
 *
 * Every check is a plain object with a `run` function that reports what it
 * found. Nothing here touches the DOM — rendering is entirely the job of
 * ui.js — which keeps the checks readable and lets the list be reordered or
 * extended without going near the markup.
 *
 * A check returns:
 *   status  one of STATUS
 *   detail  short text for the right-hand column
 *   notes   lines for the console, so a failure explains itself
 */

/** Mirrors the [data-status] selectors in css/main.css. */
export const STATUS = Object.freeze({
  PASS: "pass",
  FAIL: "fail",
  WARN: "warn",
  BUSY: "busy",
});

const note = (message, kind = "") => ({ message, kind });

/**
 * Device enumeration is needed by two checks. Caching it on the shared context
 * keeps the browser from being asked twice and keeps both checks agreeing.
 */
async function getDevices(context) {
  if (!context.devices) {
    context.devices = await navigator.mediaDevices.enumerateDevices();
  }
  return context.devices;
}

/**
 * Chrome populates the voice list asynchronously — getVoices() returns an empty
 * array on the first call and fills in later. Without this wait the check
 * reports "no voices" on a machine that has plenty.
 */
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
    // getUserMedia is simply absent outside one, and the error thrown in that
    // case points nowhere useful. Checking it separately names the real cause.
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
    // Runs after the permission check on purpose: device labels stay blank
    // until access has been granted.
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
    // Firefox does not enumerate audiooutput at all, so an empty list is not
    // evidence of a missing speaker. Warn rather than fail.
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
    id: "webgpu",
    name: "WebGPU",
    optional: true,
    // Not needed yet. Speech recognition will want it later and falls back to
    // WASM without it — slower, but working. Hence optional.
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
