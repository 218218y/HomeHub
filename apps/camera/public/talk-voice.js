import init, { FluidVad, VadOptions } from './fluidvad.js';

const detectionRate = 16000;

function speechSamples(input) {
  const result = new Float32Array(input.length / 3);
  for (let i = 0; i < result.length; i++) {
    const j = 3 * i;
    result[i] = (input[j] + input[j + 1] + input[j + 2]) / 3;
  }
  return result;
}

try {
  await init();
  const options = new VadOptions();
  options.threshold = 0.65;
  options.minSpeechDuration = 0.13;
  options.minSilenceDuration = 0.15;
  options.speechPadding = 0;
  options.maxSpeechDuration = Infinity;
  const vad = new FluidVad(options);
  let total = 0;
  self.onmessage = ({ data: { pcm, edge } }) => {
    const samples = speechSamples(pcm);
    let start = total;
    let end = total += samples.length;
    for (const event of vad.push(samples)) {
      if (event.isStart) start = event.sampleIndex;
      else end = event.sampleIndex;
      event.free();
    }
    if (vad.isSpeaking && Number.isFinite(edge)) {
      postMessage({ from: edge + (start - total) / detectionRate, until: edge + (end - total) / detectionRate });
    }
  };
  postMessage({ ready: true });
} catch { postMessage({ failed: true }); }
