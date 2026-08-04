/**
 * Speech output, using the browser's built-in speechSynthesis.
 *
 * These are the operating system's own voices — free, offline, instant, and
 * robotic. That last part is deliberate for now: it is the same bet as
 * whisper-tiny, a crude honest placeholder that proves the wiring, with a
 * natural-sounding voice as a known later upgrade. Nothing here leaves the
 * machine.
 */

const synth = window.speechSynthesis;

/**
 * Voices load asynchronously in Chrome — getVoices() is empty on the first
 * call and fills in later, the same quirk the readiness check works around.
 */
export function listVoices(timeoutMs = 1500) {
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

/**
 * A sensible default: a locally installed English voice, since those speak
 * with no network round trip. Falls back to any English voice, then anything.
 */
export function pickDefault(voices) {
  return voices.find((v) => v.lang.startsWith("en") && v.localService)
      ?? voices.find((v) => v.lang.startsWith("en"))
      ?? voices[0]
      ?? null;
}

/**
 * Speaks text and resolves when it finishes.
 *
 * Cancels anything already playing first, so a new turn interrupts the old one
 * rather than queuing behind it — which is what a real conversation needs, and
 * what barge-in will build on later.
 */
export function speak(text, { voice, rate = 1, pitch = 1 } = {}) {
  return new Promise((resolve, reject) => {
    if (!text) {
      resolve();
      return;
    }
    synth.cancel();

    const utterance = new SpeechSynthesisUtterance(text);
    if (voice) utterance.voice = voice;
    utterance.rate = rate;
    utterance.pitch = pitch;

    utterance.addEventListener("end", () => resolve());
    utterance.addEventListener("error", (event) => {
      // Cancelling to start a new turn fires "interrupted"/"canceled" on the
      // utterance being replaced. That is expected, not a failure.
      if (event.error === "interrupted" || event.error === "canceled") resolve();
      else reject(new Error(event.error));
    });

    synth.speak(utterance);
  });
}

export function stop() {
  synth.cancel();
}
