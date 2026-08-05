// Speech output via the browser's built-in speechSynthesis — the OS voices.
// Free, offline, and robotic; a natural voice is a later upgrade.

const synth = window.speechSynthesis;

// Voices load asynchronously in Chrome — getVoices() is empty on the first call.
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

// Prefer a locally installed English voice; fall back to any English, then any.
export function pickDefault(voices) {
  return voices.find((v) => v.lang.startsWith("en") && v.localService)
      ?? voices.find((v) => v.lang.startsWith("en"))
      ?? voices[0]
      ?? null;
}

// Cancels anything already playing so a new turn interrupts the old one.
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
      // cancel() fires "interrupted"/"canceled" on the replaced utterance.
      if (event.error === "interrupted" || event.error === "canceled") resolve();
      else reject(new Error(event.error));
    });

    synth.speak(utterance);
  });
}

export function stop() {
  synth.cancel();
}
