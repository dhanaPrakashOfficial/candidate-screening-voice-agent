// Speech output with two engines:
//   system — the browser's built-in voices (free, offline, robotic)
//   fish   — Fish Audio cloud TTS via the local proxy (natural, paid, needs key)
//
// Fish audio is played through a WebAudio AudioContext, so the mic's echo
// canceller can hear and cancel it. The system voice can't be cancelled (it
// plays outside the browser's audio pipeline), so barge-in there wants headphones.

import { voiceInput } from "./ambience.js";

const synth = window.speechSynthesis;

let audioContext = null;
let scheduled = [];         // Fish playback nodes queued on the audio clock
let settleCurrent = null;   // resolves whoever is awaiting the reply
let inflight = null;        // AbortController for an in-flight /api/tts request
let generation = 0;         // bumped by stop(); invalidates in-flight work
let systemVoice = null;     // chosen default system voice
let playhead = null;        // audio-clock time the next fragment belongs at

// A reply carries directions for how to say it: [speed=1.1] sets the pace of
// what follows, [pause] and [breath] are beats of silence. Anything else in
// brackets is dropped — the engine ignores what it doesn't know, and a
// hallucinated direction should never be read out as words.
const DIRECTION = /\[([a-z_]+)(?:=([0-9.]+))?\]/gi;
const BEATS = { breath: 0.18, pause: 0.40 }; // ±20% each time, never a fixed beat

// People never say two sentences at exactly the same pace. Each sentence gets
// a small random drift (±4%) around the speed the model asked for — enough to
// break the metronome, too little to hear as a change of speed.
// Fish's natural pace reads slow on a phone call, and the model mostly asks
// for 0.9-1.05. This lifts every Fish fragment by the same factor, so the
// model's relative pacing (slower for a name, faster for the routine middle)
// still holds — it just all happens quicker. 1 = Fish's own speed.
const FISH_PACE = 1.15;

const humanise = (speed) => Math.round(speed * (0.96 + Math.random() * 0.08) * 100) / 100;

// Splitting at each direction is what makes this fast as well as expressive:
// speed is a per-request setting, so the reply has to be cut anyway — and once
// it is cut, the first fragment can start playing while the rest is still
// being synthesised.
export function plan(text) {
  const steps = [];
  let speed = 1;
  let cursor = 0;

  // A direction dropped at the end of a sentence — which the model does — can
  // leave a fragment of bare punctuation behind. Nothing to say, so nothing to
  // spend a synthesis request on.
  const speakable = (fragment) => /[a-z0-9]/i.test(fragment);
  const add = (fragment) => {
    if (!speakable(fragment)) return;
    for (const sentence of bySentence(fragment.trim())) {
      steps.push({ say: sentence, speed: humanise(speed) });
    }
  };

  for (const match of text.matchAll(DIRECTION)) {
    add(text.slice(cursor, match.index));
    const [, name, value] = match;
    const key = name.toLowerCase();
    if (key === "speed" && value) speed = Number(value);
    else if (key in BEATS) steps.push({ wait: BEATS[key] * (0.8 + Math.random() * 0.4) });
    cursor = match.index + match[0].length;
  }

  add(text.slice(cursor));
  return steps;
}

// Sentence ends are natural cut points, and cutting is what lets the first
// words play while the rest is still being synthesised. Doing it here rather
// than asking the model to mark it up means the speed-up happens on every
// reply, not only the ones where a small model remembered to add a direction.
const SENTENCE_END = /(?<=[.!?…])\s+/;
const TOO_SHORT = 24; // a fragment below this costs more in seams than it saves

function bySentence(fragment) {
  const parts = [];
  for (const piece of fragment.split(SENTENCE_END)) {
    const sentence = piece.trim();
    if (!sentence) continue;
    const previous = parts[parts.length - 1];
    // Glue a short tail onto its neighbour: "Right." on its own is a request
    // and a seam for almost no audio.
    if (previous && (sentence.length < TOO_SHORT || previous.length < TOO_SHORT)) {
      parts[parts.length - 1] = `${previous} ${sentence}`;
    } else {
      parts.push(sentence);
    }
  }
  return parts;
}

// Call from a user gesture (the Initiate click) so the browser allows playback.
export function prepareAudio() {
  if (!audioContext) audioContext = new AudioContext();
  if (audioContext.state === "suspended") audioContext.resume();
  return audioContext;
}

// Queues a fragment on the audio clock, after whatever is already waiting there.
// Returns its length in seconds, or 0 if there was nothing to play.
function queue(buffer) {
  if (!buffer || !audioContext) return 0;
  // Behind the clock means synthesis lost the race; start now rather than
  // scheduling in the past.
  playhead = Math.max(playhead ?? 0, audioContext.currentTime);
  const source = audioContext.createBufferSource();
  source.buffer = buffer;
  // Through the room (ambience.js) rather than straight out, so the voice
  // carries a little reverb and sits in the same space as the room tone.
  source.connect(voiceInput(audioContext));
  source.start(playhead);
  scheduled.push(source);
  playhead += buffer.duration;
  return buffer.duration;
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

// onStart fires the moment sound actually begins, which is the number worth
// timing — the promise itself only settles when playback is over, and that
// includes however long the reply takes to say. It never fires if a barge-in
// lands first.
export async function speak(text, { engine = "system", onStart } = {}) {
  if (!text) return;
  return engine === "fish" ? speakFish(text, onStart) : speakSystem(text, onStart);
}

async function speakSystem(text, onStart) {
  if (!systemVoice) systemVoice = pickDefault(await loadVoices());
  // The system voice reads everything it is given, so directions have to come
  // out first or "[speed=0.9]" is spoken as "speed equals zero point nine".
  const words = plan(text).filter((step) => step.say).map((step) => step.say).join(" ");
  if (!words) return;
  return new Promise((resolve, reject) => {
    synth.cancel();
    const utterance = new SpeechSynthesisUtterance(words);
    if (systemVoice) utterance.voice = systemVoice;
    utterance.addEventListener("start", () => onStart?.());
    utterance.addEventListener("end", () => resolve());
    utterance.addEventListener("error", (event) => {
      if (event.error === "interrupted" || event.error === "canceled") resolve();
      else reject(new Error(event.error));
    });
    synth.speak(utterance);
  });
}

// One fragment: fetched, decoded, ready to be placed on the audio clock. A
// barge-in can land while fetching or while decoding, and the playback node
// does not exist yet in either window — hence the generation check on the way
// out and the abort controller on the way in.
async function fetchFragment(text, speed, mine) {
  const controller = new AbortController();
  inflight = controller;

  let response;
  try {
    response = await fetch("/api/tts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text, speed }),
      signal: controller.signal,
    });
  } catch (error) {
    // An interrupted reply is a normal outcome, not a failure to report.
    if (error.name === "AbortError") return null;
    throw error;
  } finally {
    if (inflight === controller) inflight = null;
  }

  if (!response.ok) {
    const err = await response.json().catch(() => ({}));
    throw new Error(err.error || `fish audio returned ${response.status}`);
  }

  const bytes = await response.arrayBuffer();
  if (generation !== mine) return null;

  if (!audioContext) audioContext = new AudioContext();
  if (audioContext.state === "suspended") await audioContext.resume();
  const buffer = await audioContext.decodeAudioData(bytes);
  return generation === mine ? buffer : null;
}

// Speaks a reply fragment by fragment. Each is synthesised only when its turn
// comes, so the caller hears the first words while the rest is still being
// made — the whole reply never has to exist before anything is said.
async function speakFish(text, onStart) {
  const mine = generation;
  const steps = plan(text);

  let finished;
  const done = new Promise((resolve) => { finished = resolve; });
  settleCurrent = finished;

  let spoke = false;

  for (const step of steps) {
    if (generation !== mine) return;

    if (step.wait !== undefined) {
      if (playhead !== null) playhead += step.wait;
      continue;
    }

    const pace = Math.round(step.speed * FISH_PACE * 100) / 100;
    const buffer = await fetchFragment(step.say, pace, mine);
    if (!buffer || generation !== mine) return;

    if (!queue(buffer)) return;

    if (!spoke) {
      spoke = true;
      onStart?.();
    }

    const source = scheduled[scheduled.length - 1];

    // Only the last fragment settles the reply.
    source.onended = () => {
      if (scheduled[scheduled.length - 1] !== source) return;
      if (settleCurrent === finished) {
        scheduled = [];
        settleCurrent = null;
        finished();
      }
    };
  }

  // Nothing was said — an empty reply, or one that was all directions.
  if (!spoke) finished();
  return done;
}

// Ends every queued fragment and releases whoever is awaiting the reply.
// Resolve, not reject: being cut off mid-sentence is the expected end of a
// barged-in turn. Fragments scheduled for later must go too, or the rest of an
// interrupted reply would still arrive on time.
function endPlayback() {
  for (const source of scheduled) {
    try {
      source.onended = null;
      source.stop();
    } catch { /* already stopped, or never started */ }
  }
  scheduled = [];
  playhead = null;   // the next turn starts from the clock, not from this one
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
