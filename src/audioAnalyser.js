let analyser = null;
let freqData = null;

export async function initAudio() {
  try {
    const sources = await window.spotify.getDesktopSources();
    if (!sources?.length) return;

    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        mandatory: {
          chromeMediaSource: 'desktop',
          chromeMediaSourceId: sources[0].id,
        },
      },
      video: {
        mandatory: {
          chromeMediaSource: 'desktop',
          chromeMediaSourceId: sources[0].id,
        },
      },
    });

    stream.getVideoTracks().forEach(t => t.stop());

    const ctx = new AudioContext({ latencyHint: 'interactive', sampleRate: 44100 });
    analyser = ctx.createAnalyser();
    analyser.fftSize = 2048; // ~21.5 Hz per bin: ~5 bins across the kick band for the SuperFlux max filter
    analyser.smoothingTimeConstant = 0;
    freqData = new Uint8Array(analyser.frequencyBinCount);
    prevData = new Uint8Array(analyser.frequencyBinCount);

    const binHz = ctx.sampleRate / analyser.fftSize;
    kickStart = Math.max(1, Math.floor(KICK_LOW_HZ / binHz)); // skip DC bin
    kickEnd = Math.ceil(KICK_HIGH_HZ / binHz);
    midStart = Math.floor(MID_LOW_HZ / binHz);
    midEnd = Math.ceil(MID_HIGH_HZ / binHz);
    highStart = Math.floor(HIGH_LOW_HZ / binHz);
    highEnd = Math.min(analyser.frequencyBinCount - 1, Math.ceil(HIGH_HIGH_HZ / binHz));

    ctx.createMediaStreamSource(stream).connect(analyser);
  } catch (e) {
    console.warn('Audio capture unavailable:', e.message);
  }
}

// ---- Onset detection ----
// SuperFlux-style flux (madmom) + local-peak picking + minimum beat gap,
// with the output strength blended with absolute kick-band loudness.
const KICK_LOW_HZ = 40;
const KICK_HIGH_HZ = 150;
const HISTORY_FRAMES = 60;   // ~1s at 60fps for the adaptive threshold
const SENSITIVITY = 1.5;     // std devs above the recent mean to count as a beat
const MIN_FLUX = 0.01;       // ignore near-silence
const MIN_GAP_MS = 100;      // one kick never fires twice
const ENERGY_PEAK_DECAY = 0.995; // running loudness peak relaxes over a few seconds
const FLUX_WEIGHT = 0.45;    // strength = sharpness of the hit…
const ENERGY_WEIGHT = 0.55;  // …blended with how loud the kick band is

// Texture bands, used for the ring's sideways motion
const MID_LOW_HZ = 250, MID_HIGH_HZ = 2000;    // vocals, synths, guitars
const HIGH_LOW_HZ = 2000, HIGH_HIGH_HZ = 8000; // hi-hats, snares, claps
const TEXTURE_PEAK_DECAY = 0.99;               // running peaks for normalisation

let midStart = 0, midEnd = 0, highStart = 0, highEnd = 0;
let midPeak = 0.01, highFluxPeak = 0.01;
let texture = { mid: 0, highHit: 0 };

// { mid: 0–1 mid-range loudness, highHit: 0–1 strength of a hi-hat/snare hit }
// Updated by getOnsetStrength(), so call that first each frame.
export function getTexture() { return texture; }

function updateTexture() {
  let mid = 0;
  for (let i = midStart; i <= midEnd; i++) mid += freqData[i];
  mid /= (midEnd - midStart + 1) * 255;

  let highFlux = 0;
  for (let i = highStart; i <= highEnd; i++) {
    highFlux += Math.max(0, freqData[i] - prevData[i]);
  }
  highFlux /= (highEnd - highStart + 1) * 255;

  midPeak = Math.max(mid, midPeak * TEXTURE_PEAK_DECAY, 0.01);
  highFluxPeak = Math.max(highFlux, highFluxPeak * TEXTURE_PEAK_DECAY, 0.01);

  // squared so only real hits register, not constant hiss
  texture = { mid: mid / midPeak, highHit: (highFlux / highFluxPeak) ** 2 };
}

let prevData = null;
let kickStart = 1;
let kickEnd = 4;
const history = [];

// one-frame lookahead for peak picking: we judge the previous frame once
// we know whether the current frame is lower
let fluxBefore = 0;   // frame n-2
let fluxCandidate = 0; // frame n-1
let energyCandidate = 0;
let candidateThreshold = Infinity;
let candidateStd = 0;

let energyPeak = 0.01;
let lastBeatAt = 0;

function kickFlux() {
  // SuperFlux: compare each bin against the max of its neighbours in the
  // previous frame, so slight pitch drift (bass lines, vibrato) doesn't count
  let flux = 0;
  for (let i = kickStart; i <= kickEnd; i++) {
    const prevMax = Math.max(prevData[i - 1] ?? 0, prevData[i], prevData[i + 1] ?? 0);
    flux += Math.max(0, freqData[i] - prevMax);
  }
  return flux / ((kickEnd - kickStart + 1) * 255);
}

function kickEnergy() {
  let sum = 0;
  for (let i = kickStart; i <= kickEnd; i++) sum += freqData[i];
  return sum / ((kickEnd - kickStart + 1) * 255);
}

// Returns 0–1: how hard the current hit is. 0 = no beat.
export function getOnsetStrength() {
  if (!analyser || !freqData) return null;
  analyser.getByteFrequencyData(freqData);

  const flux = kickFlux();
  const energy = kickEnergy();
  updateTexture();
  prevData.set(freqData);

  energyPeak = Math.max(energy, energyPeak * ENERGY_PEAK_DECAY, 0.01);

  // Decide on the previous frame: it's a beat only if it's a local peak
  // (≥ the frame before, > this frame), above the adaptive threshold,
  // and far enough from the last beat.
  let strength = 0;
  const now = performance.now();
  const isPeak = fluxCandidate >= fluxBefore && fluxCandidate > flux;
  if (
    isPeak &&
    fluxCandidate >= MIN_FLUX &&
    fluxCandidate > candidateThreshold &&
    now - lastBeatAt >= MIN_GAP_MS
  ) {
    const fluxScore = Math.min(1,
      (fluxCandidate - candidateThreshold) / Math.max(candidateStd * 4, 0.02));
    const energyScore = (energyCandidate / energyPeak) ** 2; // only near-peak loudness scores high
    strength = Math.min(1, FLUX_WEIGHT * fluxScore + ENERGY_WEIGHT * energyScore);
    lastBeatAt = now;
  }

  // adaptive threshold for the current frame, from history before it
  let mean = 0;
  for (const v of history) mean += v;
  mean = history.length ? mean / history.length : 0;
  let variance = 0;
  for (const v of history) variance += (v - mean) ** 2;
  const std = history.length ? Math.sqrt(variance / history.length) : 0;

  history.push(flux);
  if (history.length > HISTORY_FRAMES) history.shift();

  // shift the lookahead window
  fluxBefore = fluxCandidate;
  fluxCandidate = flux;
  energyCandidate = energy;
  candidateThreshold = mean + SENSITIVITY * std;
  candidateStd = std;

  return strength;
}
