// Speech output with two engines:
//   system — the browser's built-in voices (free, offline, robotic)
//   fish   — Fish Audio cloud TTS via the local proxy (natural, paid, needs key)
//
// Fish audio is played through a WebAudio AudioContext, so the mic's echo
// canceller can hear and cancel it. The system voice can't be cancelled (it
// plays outside the browser's audio pipeline), so barge-in there wants headphones.

const synth = window.speechSynthesis;

let audioContext = null;
let currentSource = null;   // active Fish playback node
let settleCurrent = null;   // resolves whoever is awaiting that node
let inflight = null;        // AbortController for an in-flight /api/tts request
let generation = 0;         // bumped by stop(); invalidates in-flight work
let systemVoice = null;     // chosen default system voice

// Call from a user gesture (the Initiate click) so the browser allows playback.
export function prepareAudio() {
  if (!audioContext) audioContext = new AudioContext();
  if (audioContext.state === "suspended") audioContext.resume();
}

// Voices load asynchronously in Chrome — getVoices() is empty on the first call.
function loadVoices(timeoutMs = 1500) {
  return new Promise((resolve) => {
    const existing = synth.getVoices();
    if (existing.length) {
      resolve(existing);
      return;
    }
    const finish = () => {
      clearTimeout(timer);
      resolve(synth.getVoices());
    };
    const timer = setTimeout(finish, timeoutMs);
    synth.addEventListener("voiceschanged", finish, { once: true });
  });
}

// Prefer a locally installed English voice; fall back to any English, then any.
function pickDefault(voices) {
  return voices.find((v) => v.lang.startsWith("en") && v.localService)
      ?? voices.find((v) => v.lang.startsWith("en"))
      ?? voices[0]
      ?? null;
}

export async function speak(text, { engine = "system" } = {}) {
  if (!text) return;
  return engine === "fish" ? speakFish(text) : speakSystem(text);
}

async function speakSystem(text) {
  if (!systemVoice) systemVoice = pickDefault(await loadVoices());
  return new Promise((resolve, reject) => {
    synth.cancel();
    const utterance = new SpeechSynthesisUtterance(text);
    if (systemVoice) utterance.voice = systemVoice;
    utterance.addEventListener("end", () => resolve());
    utterance.addEventListener("error", (event) => {
      if (event.error === "interrupted" || event.error === "canceled") resolve();
      else reject(new Error(event.error));
    });
    synth.speak(utterance);
  });
}

// A reply is fetched, decoded, then played, and a barge-in can land in any of
// those three windows. The node only exists in the third, so stop() alone can't
// cancel the first two — hence the generation counter and the abort controller.
async function speakFish(text) {
  const mine = generation;
  const controller = new AbortController();
  inflight = controller;

  let response;
  try {
    response = await fetch("/api/tts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
      signal: controller.signal,
    });
  } catch (error) {
    // An interrupted reply is a normal outcome, not a failure to report.
    if (error.name === "AbortError") return;
    throw error;
  } finally {
    if (inflight === controller) inflight = null;
  }

  if (!response.ok) {
    const err = await response.json().catch(() => ({}));
    throw new Error(err.error || `fish audio returned ${response.status}`);
  }

  const bytes = await response.arrayBuffer();
  if (generation !== mine) return; // interrupted while downloading

  if (!audioContext) audioContext = new AudioContext();
  if (audioContext.state === "suspended") await audioContext.resume();
  const buffer = await audioContext.decodeAudioData(bytes);
  if (generation !== mine) return; // interrupted while decoding

  return new Promise((resolve) => {
    endPlayback(); // never let two replies overlap
    const source = audioContext.createBufferSource();
    source.buffer = buffer;
    source.connect(audioContext.destination);
    source.onended = () => {
      if (currentSource !== source) return; // superseded; already settled
      currentSource = null;
      settleCurrent = null;
      resolve();
    };
    currentSource = source;
    settleCurrent = resolve;
    source.start();
  });
}

// Ends the playing node and releases whoever is awaiting it. Resolve, not
// reject: being cut off mid-sentence is the expected end of a barged-in turn.
function endPlayback() {
  if (currentSource) {
    try {
      currentSource.onended = null;
      currentSource.stop();
    } catch { /* already stopped */ }
    currentSource = null;
  }
  const settle = settleCurrent;
  settleCurrent = null;
  settle?.();
}

// Silences both engines — what a barge-in calls to cut the agent off.
export function stop() {
  synth.cancel();
  // Whatever is still downloading or decoding belongs to a turn that is over.
  generation += 1;
  inflight?.abort();
  inflight = null;
  endPlayback();
}
