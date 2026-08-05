// Microphone capture: records while the talk button is held, then returns
// 16 kHz mono samples — the one format Whisper accepts.

const TARGET_SAMPLE_RATE = 16000; // Whisper is trained at 16 kHz mono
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

// Rendering through an OfflineAudioContext fixed at 16 kHz resamples and
// downmixes in one pass, using the browser's own resampler.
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

export const durationOf = (samples) => samples.length / TARGET_SAMPLE_RATE;
