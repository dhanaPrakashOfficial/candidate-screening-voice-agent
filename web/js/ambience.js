// Liveness: the sound of a recruiter calling from a busy office floor, so the
// call doesn't sound like a voice in a vacuum. All of it runs on the same
// WebAudio context as the Fish voice, so the mic's echo canceller hears it and
// removes it before speech detection does.
//
//   room tone — low broadband air, the whole call; the line is never silent
//   chatter   — other agents on other calls: real voices (web/audio/babble/,
//               made by tools/make_babble.py), cut into fragments, muffled,
//               panned, sped up or slowed down, and pushed far back in a big
//               reverb so no sentence is ever intelligible
//   typing    — the odd burst of keystrokes from a nearby desk
//   swells    — the whole bed drifts louder and quieter on its own, the way a
//               floor gets busier and calmer
//   the voice — the agent's own voice gets a small, close room
//
// The system voice plays outside WebAudio, so it gets the bed but not the
// room on its voice.

const BABBLE_DIR = "./audio/babble/";

// Level 0..100 → linear gains. Room tone was measured after its filters: about
// -45 dBFS RMS at the default 40. Chatter sits a little under the agent's
// voice at 100 and well under it at the default — present, never competing.
const TONE_AT_MAX = 0.1;
const BABBLE_AT_MAX = 0.3;
const TYPING_AT_MAX = 0.08;
const VOICE_ROOM_AT_MAX = 0.35;  // reverb send on the agent's own voice

const MAX_TALKERS = 3;           // overlapping chatter fragments at once
const FADE_IN = 1.5;
const FADE_OUT = 0.4;

const rand = (lo, hi) => lo + Math.random() * (hi - lo);

let graph = null;   // built once per AudioContext
let running = null; // { timers:Set, sources:Set } while a call runs
let level = 40;
let clips = null;   // decoded chatter buffers, loaded once

/* ---------- synthesised material ---------- */

// Brown noise: integrated white noise, energy tilted low. Unfiltered white
// noise sounds like hiss; this sounds like a room.
function roomToneBuffer(ctx, seconds = 8) {
  const length = Math.floor(ctx.sampleRate * seconds);
  const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
  const data = buffer.getChannelData(0);
  let last = 0;
  for (let i = 0; i < length; i++) {
    last = (last + 0.02 * (Math.random() * 2 - 1)) / 1.02;
    data[i] = last * 3.5;
  }
  // Crossfade the ends so the loop has no click.
  const seam = Math.floor(ctx.sampleRate * 0.25);
  for (let i = 0; i < seam; i++) {
    const t = i / seam;
    data[i] = data[i] * t + data[length - seam + i] * (1 - t);
  }
  return buffer;
}

// Decaying noise, darkened as it decays (walls absorb highs first), with a
// pre-delay. Small and dry for the agent's voice; long and dark for the floor.
function impulse(ctx, seconds, preDelay, darkening) {
  const rate = ctx.sampleRate;
  const length = Math.floor(rate * seconds);
  const start = Math.floor(rate * preDelay);
  const ir = ctx.createBuffer(2, length, rate);
  for (let channel = 0; channel < 2; channel++) {
    const data = ir.getChannelData(channel);
    let smoothed = 0;
    for (let i = start; i < length; i++) {
      const t = (i - start) / (length - start);
      const damping = darkening[0] + (darkening[1] - darkening[0]) * t;
      smoothed = smoothed * damping + (Math.random() * 2 - 1) * (1 - damping);
      data[i] = smoothed * Math.pow(1 - t, 3);
    }
  }
  return ir;
}

// One keystroke: a few milliseconds of bright noise with a fast decay.
function keyBuffer(ctx) {
  const length = Math.floor(ctx.sampleRate * 0.012);
  const buffer = ctx.createBuffer(1, length, ctx.sampleRate);
  const data = buffer.getChannelData(0);
  for (let i = 0; i < length; i++) {
    data[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / length, 6);
  }
  return buffer;
}

/* ---------- the graph ---------- */

function build(ctx) {
  if (graph?.ctx === ctx) return graph;

  // The agent's voice: dry straight out, plus a send into a small room.
  const voice = ctx.createGain();
  const voiceRoom = ctx.createConvolver();
  voiceRoom.buffer = impulse(ctx, 0.7, 0.012, [0.25, 0.95]);
  const voiceWet = ctx.createGain();
  voice.connect(ctx.destination);
  voice.connect(voiceRoom).connect(voiceWet).connect(ctx.destination);

  // The bed: everything that isn't the agent. One gain for the level, one
  // the swells move, so the slider and the drift never fight over a value.
  const bed = ctx.createGain();
  bed.gain.value = 0;
  const swell = ctx.createGain();
  swell.connect(bed).connect(ctx.destination);

  // The floor: a big dark space that the chatter and typing sit in.
  const floor = ctx.createConvolver();
  floor.buffer = impulse(ctx, 1.8, 0.03, [0.5, 0.97]);
  floor.connect(swell);

  // Room tone, band-limited so it reads as air rather than a broken speaker.
  const highpass = ctx.createBiquadFilter();
  highpass.type = "highpass";
  highpass.frequency.value = 90;
  const lowpass = ctx.createBiquadFilter();
  lowpass.type = "lowpass";
  lowpass.frequency.value = 1200;
  const tone = ctx.createGain();
  tone.gain.value = TONE_AT_MAX;
  highpass.connect(lowpass).connect(tone).connect(swell);

  graph = {
    ctx, voice, voiceWet, bed, swell, floor, toneIn: highpass,
    toneBuffer: roomToneBuffer(ctx), key: keyBuffer(ctx),
  };
  applyLevel(false);
  return graph;
}

function applyLevel(ramp = true) {
  if (!graph) return;
  const amount = level / 100;
  const target = running ? amount : 0;
  if (!ramp) {
    graph.voiceWet.gain.value = amount * VOICE_ROOM_AT_MAX;
    graph.bed.gain.value = target;
    return;
  }
  // A short glide, so dragging the slider mid-call doesn't zipper.
  const now = graph.ctx.currentTime;
  graph.voiceWet.gain.setTargetAtTime(amount * VOICE_ROOM_AT_MAX, now, 0.1);
  graph.bed.gain.setTargetAtTime(target, now, 0.1);
}

/* ---------- the moving parts ---------- */

// Runs fn after a random delay, again and again, until the call ends.
function every(lo, hi, fn) {
  const tick = () => {
    if (!running) return;
    fn();
    later();
  };
  const later = () => {
    const id = setTimeout(() => { running?.timers.delete(id); tick(); }, rand(lo, hi) * 1000);
    running.timers.add(id);
  };
  later();
}

// Bound to the call that started the source: a fragment still fading out of
// the last call must not touch the next one's bookkeeping.
function track(source, onEnd) {
  const call = running;
  call.sources.add(source);
  source.onended = () => {
    call.sources.delete(source);
    onEnd?.(call);
  };
}

// One fragment of someone else's call: a random 1.5-4 s slice from a random
// clip, never from the start, so it lands mid-sentence the way overheard
// speech does. The playback rate is the "different people" trick — the same
// handful of clips at 0.86-1.14x shift pitch and pace into new voices.
function talker() {
  if (!clips?.length || !running) return;
  if (running.talking >= MAX_TALKERS) return;
  const { ctx, floor, swell } = graph;
  const clip = clips[Math.floor(Math.random() * clips.length)];
  const rate = rand(0.86, 1.14);
  // Both in clip time; the rate stretches them on playback.
  const length = Math.min(rand(1.5, 4), clip.duration * 0.8);
  const offset = rand(0, Math.max(0, clip.duration - length));

  const source = ctx.createBufferSource();
  source.buffer = clip;
  source.playbackRate.value = rate;

  // Muffled by distance and partitions; each fragment a slightly different
  // distance away.
  const muffle = ctx.createBiquadFilter();
  muffle.type = "lowpass";
  muffle.frequency.value = rand(1300, 2400);
  const pan = ctx.createStereoPanner();
  pan.pan.value = rand(-0.9, 0.9);
  const envelope = ctx.createGain();
  const peak = BABBLE_AT_MAX * rand(0.35, 1);
  const now = ctx.currentTime;
  const seconds = length / rate;
  envelope.gain.setValueAtTime(0, now);
  envelope.gain.linearRampToValueAtTime(peak, now + 0.35);
  envelope.gain.setValueAtTime(peak, now + Math.max(0.4, seconds - 0.5));
  envelope.gain.linearRampToValueAtTime(0, now + seconds);

  // Mostly reverb, a little direct: far away, but not mush.
  const direct = ctx.createGain();
  direct.gain.value = 0.25;
  source.connect(muffle).connect(pan).connect(envelope);
  envelope.connect(floor);
  envelope.connect(direct).connect(swell);

  running.talking += 1;
  track(source, (call) => { call.talking -= 1; });
  source.start(now, offset, length);
}

// Someone typing at a nearby desk: a run of keystrokes with human timing —
// uneven gaps, the odd pause, the space bar a little heavier.
function typing() {
  if (!running) return;
  const { ctx, floor, swell, key } = graph;
  const pan = ctx.createStereoPanner();
  pan.pan.value = rand(-0.8, 0.8);
  const bright = ctx.createBiquadFilter();
  bright.type = "bandpass";
  bright.frequency.value = rand(2500, 4500);
  bright.Q.value = 0.8;
  const gain = ctx.createGain();
  gain.gain.value = TYPING_AT_MAX;
  bright.connect(pan).connect(gain);
  gain.connect(swell);
  gain.connect(floor);

  let at = ctx.currentTime + 0.05;
  const strokes = Math.floor(rand(8, 32));
  for (let i = 0; i < strokes; i++) {
    const stroke = ctx.createBufferSource();
    stroke.buffer = key;
    stroke.playbackRate.value = rand(0.8, 1.3);
    const loud = ctx.createGain();
    loud.gain.value = Math.random() < 0.15 ? 1.6 : rand(0.4, 1);
    stroke.connect(loud).connect(bright);
    track(stroke);
    stroke.start(at);
    at += Math.random() < 0.1 ? rand(0.35, 0.8) : rand(0.07, 0.19);
  }
}

// The floor gets busier and calmer: the bed drifts between about -5 and +3 dB
// over a few seconds, so the background is never a fixed loop.
function drift() {
  if (!running) return;
  const { ctx, swell } = graph;
  const now = ctx.currentTime;
  swell.gain.cancelScheduledValues(now);
  swell.gain.setValueAtTime(swell.gain.value, now);
  swell.gain.linearRampToValueAtTime(rand(0.55, 1.4), now + rand(2, 4.5));
}

async function loadClips(ctx) {
  if (clips) return clips;
  const names = await (await fetch(`${BABBLE_DIR}index.json`)).json();
  const decoded = await Promise.all(names.map(async (name) => {
    try {
      const bytes = await (await fetch(BABBLE_DIR + name)).arrayBuffer();
      return await ctx.decodeAudioData(bytes);
    } catch {
      return null; // one bad clip shouldn't silence the floor
    }
  }));
  clips = decoded.filter(Boolean);
  return clips;
}

/* ---------- public ---------- */

// Where the agent's voice should be connected instead of the destination.
export function voiceInput(ctx) {
  return build(ctx).voice;
}

// Opens the line: the bed fades in, then the floor comes to life.
export function start(ctx) {
  const g = build(ctx);
  if (running) return;
  running = { timers: new Set(), sources: new Set(), talking: 0 };

  const tone = ctx.createBufferSource();
  tone.buffer = g.toneBuffer;
  tone.loop = true;
  tone.connect(g.toneIn);
  track(tone);
  tone.start();

  const now = ctx.currentTime;
  g.bed.gain.cancelScheduledValues(now);
  g.bed.gain.setValueAtTime(0, now);
  g.bed.gain.linearRampToValueAtTime(level / 100, now + FADE_IN);
  g.swell.gain.value = 1;

  // Chatter starts once the clips are in; the room tone doesn't wait for it.
  loadClips(ctx).then(() => {
    if (!running) return;
    talker();
    every(0.6, 2.8, talker);
  }).catch(() => { /* no clips: room tone and typing still play */ });
  every(5, 16, typing);
  every(3, 8, drift);
}

export function stop() {
  if (!running || !graph) return;
  const { ctx, bed } = graph;
  const ending = running;
  running = null;
  for (const id of ending.timers) clearTimeout(id);
  const now = ctx.currentTime;
  bed.gain.cancelScheduledValues(now);
  bed.gain.setValueAtTime(bed.gain.value, now);
  bed.gain.linearRampToValueAtTime(0, now + FADE_OUT);
  for (const source of ending.sources) {
    try { source.stop(now + FADE_OUT + 0.05); } catch { /* already stopped */ }
  }
}

/** 0..100; 0 turns the whole bed and the voice's room off. Applies live. */
export function setLevel(value) {
  level = Math.max(0, Math.min(100, Number(value) || 0));
  applyLevel();
}
