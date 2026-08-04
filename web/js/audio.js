/**
 * Microphone capture.
 *
 * Records while the talk button is held, then hands back plain audio samples.
 * Nothing here knows about speech recognition — it produces the one format
 * Whisper accepts and stops there.
 */

/** Whisper is trained on 16 kHz mono. Anything else has to be resampled. */
const TARGET_SAMPLE_RATE = 16000;

/** Small enough to update a meter smoothly, large enough to be a stable RMS. */
const ANALYSER_FFT_SIZE = 1024;

export async function createRecorder() {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      channelCount: 1,
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    },
  });

  const audioContext = new AudioContext();
  const analyser = audioContext.createAnalyser();
  analyser.fftSize = ANALYSER_FFT_SIZE;
  audioContext.createMediaStreamSource(stream).connect(analyser);

  const sampleBuffer = new Float32Array(analyser.fftSize);
  let mediaRecorder = null;
  let chunks = [];

  return {
    /** Current loudness as 0..1, for the level meter. */
    level() {
      analyser.getFloatTimeDomainData(sampleBuffer);
      let sumOfSquares = 0;
      for (const sample of sampleBuffer) sumOfSquares += sample * sample;
      return Math.sqrt(sumOfSquares / sampleBuffer.length);
    },

    start() {
      chunks = [];
      mediaRecorder = new MediaRecorder(stream);
      mediaRecorder.addEventListener("dataavailable", (event) => {
        if (event.data.size > 0) chunks.push(event.data);
      });
      mediaRecorder.start();
    },

    /** Stops recording and resolves with 16 kHz mono samples. */
    async stop() {
      if (!mediaRecorder || mediaRecorder.state === "inactive") return null;

      const recording = await new Promise((resolve) => {
        mediaRecorder.addEventListener("stop", () => {
          resolve(new Blob(chunks, { type: mediaRecorder.mimeType }));
        }, { once: true });
        mediaRecorder.stop();
      });

      return recording.size > 0 ? decodeToMono16k(recording) : null;
    },

    close() {
      stream.getTracks().forEach((track) => track.stop());
      audioContext.close();
    },
  };
}

/**
 * MediaRecorder hands back compressed audio at the device's own sample rate.
 * Decoding it and rendering through an OfflineAudioContext fixed at 16 kHz
 * resamples and downmixes in one step, using the browser's own resampler
 * rather than a hand-rolled one.
 */
async function decodeToMono16k(blob) {
  const encoded = await blob.arrayBuffer();

  const decodeContext = new AudioContext();
  const decoded = await decodeContext.decodeAudioData(encoded);
  decodeContext.close();

  const frameCount = Math.ceil(decoded.duration * TARGET_SAMPLE_RATE);
  const offline = new OfflineAudioContext(1, frameCount, TARGET_SAMPLE_RATE);

  const source = offline.createBufferSource();
  source.buffer = decoded;
  source.connect(offline.destination);
  source.start();

  const rendered = await offline.startRendering();
  return rendered.getChannelData(0);
}

/** Seconds of audio in a 16 kHz sample array. */
export const durationOf = (samples) => samples.length / TARGET_SAMPLE_RATE;
