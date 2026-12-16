// Kick detection + "texture" (mid-range loudness, hi-hat/snare hits).
// SuperFlux-style flux (madmom) + local-peak picking + minimum beat gap,
// with the output strength blended with absolute kick-band loudness.

const FFT_SIZE = 2048;       // ~21.5 Hz per bin: ~5 bins across the kick band for the SuperFlux max filter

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

// Spectrum meter: log-spaced bands, like a graphic EQ
const BAND_COUNT = 24;
const BAND_LOW_HZ = 40, BAND_HIGH_HZ = 12000;

// Creates a detector reading from `source` (any Web Audio node) in `ctx`.
// Call update() once per animation frame. It returns:
//   strength: 0–1 how hard the kick that just landed was (0 = no beat)
//   mid:      0–1 mid-range loudness relative to its recent peak
//   highHit:  0–1 strength of a hi-hat/snare hit this frame
//   bands:    Float32Array(24), 0–1 loudness per log-spaced band, low → high
export function createBeatDetector(ctx, source) {
  const analyser = ctx.createAnalyser();
  analyser.fftSize = FFT_SIZE;
  analyser.smoothingTimeConstant = 0;
  source.connect(analyser);

  const n = analyser.frequencyBinCount;
  const freqData = new Uint8Array(n);
  const prevData = new Uint8Array(n);

  const binHz = ctx.sampleRate / FFT_SIZE;
  const kickStart = Math.max(1, Math.floor(KICK_LOW_HZ / binHz)); // skip DC bin
  const kickEnd = Math.ceil(KICK_HIGH_HZ / binHz);
  const midStart = Math.floor(MID_LOW_HZ / binHz);
  const midEnd = Math.ceil(MID_HIGH_HZ / binHz);
  const highStart = Math.floor(HIGH_LOW_HZ / binHz);
  const highEnd = Math.min(n - 1, Math.ceil(HIGH_HIGH_HZ / binHz));

  // band i covers bins [bandEdges[i], bandEdges[i + 1])
  const bands = new Float32Array(BAND_COUNT);
  const bandEdges = Array.from({ length: BAND_COUNT + 1 }, (_, i) => {
    const hz = BAND_LOW_HZ * (BAND_HIGH_HZ / BAND_LOW_HZ) ** (i / BAND_COUNT);
    return Math.min(n - 1, Math.round(hz / binHz));
  });
  for (let i = 1; i <= BAND_COUNT; i++) bandEdges[i] = Math.max(bandEdges[i], bandEdges[i - 1] + 1);

  const history = [];
  // one-frame lookahead for peak picking: we judge the previous frame once
  // we know whether the current frame is lower
  let fluxBefore = 0;      // frame n-2
  let fluxCandidate = 0;   // frame n-1
  let energyCandidate = 0;
  let candidateThreshold = Infinity;
  let candidateStd = 0;
  let energyPeak = 0.01;
  let lastBeatAt = 0;
  let midPeak = 0.01, highFluxPeak = 0.01;

  const bandMean = (from, to) => {
    let sum = 0;
    for (let i = from; i <= to; i++) sum += freqData[i];
    return sum / ((to - from + 1) * 255);
  };

  // SuperFlux: compare each bin against the max of its neighbours in the
  // previous frame, so slight pitch drift (bass lines, vibrato) doesn't count
  const kickFlux = () => {
    let flux = 0;
    for (let i = kickStart; i <= kickEnd; i++) {
      const prevMax = Math.max(prevData[i - 1] ?? 0, prevData[i], prevData[i + 1] ?? 0);
      flux += Math.max(0, freqData[i] - prevMax);
    }
    return flux / ((kickEnd - kickStart + 1) * 255);
  };

  const highFlux = () => {
    let flux = 0;
    for (let i = highStart; i <= highEnd; i++) flux += Math.max(0, freqData[i] - prevData[i]);
    return flux / ((highEnd - highStart + 1) * 255);
  };

  function update() {
    analyser.getByteFrequencyData(freqData);

    const flux = kickFlux();
    const energy = bandMean(kickStart, kickEnd);
    const mid = bandMean(midStart, midEnd);
    const hiFlux = highFlux();
    prevData.set(freqData);
    for (let b = 0; b < BAND_COUNT; b++) {
      let sum = 0;
      for (let i = bandEdges[b]; i < bandEdges[b + 1]; i++) sum += freqData[i];
      bands[b] = sum / ((bandEdges[b + 1] - bandEdges[b]) * 255);
    }

    energyPeak = Math.max(energy, energyPeak * ENERGY_PEAK_DECAY, 0.01);
    midPeak = Math.max(mid, midPeak * TEXTURE_PEAK_DECAY, 0.01);
    highFluxPeak = Math.max(hiFlux, highFluxPeak * TEXTURE_PEAK_DECAY, 0.01);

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

    return {
      strength,
      mid: mid / midPeak,
      highHit: (hiFlux / highFluxPeak) ** 2, // squared so only real hits register, not hiss
      bands,
    };
  }

  return { update };
}
