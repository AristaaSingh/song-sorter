// Chromagram: how strongly each of the 12 pitch classes (C, C#, … B) is
// sounding right now, folded across octaves. Uses its own high-resolution
// analyser so low notes (a few Hz apart) land in separate bins.

const FFT_SIZE = 8192;       // ~5.4 Hz per bin at 44.1 kHz
const MIN_HZ = 55;           // A1 — below this, bins are too coarse to tell notes apart
const MAX_HZ = 2000;         // above this it's mostly harmonics and noise
const LEVEL_PEAK_DECAY = 0.995; // running loudness peak relaxes over a few seconds
const DB_FLOOR = -90;        // anything quieter counts as silence

// Creates a note detector reading from `source` (any Web Audio node) in `ctx`.
// Call update() once per animation frame; it returns a Float32Array(12)
// indexed by pitch class (0 = C, 1 = C#, … 11 = B), each 0–1. Notes that
// stand out from the rest score high; when everything is equally loud
// (drums, noise) or the song is quiet, all values stay low.
export function createChromaDetector(ctx, source) {
  const analyser = ctx.createAnalyser();
  analyser.fftSize = FFT_SIZE;
  analyser.smoothingTimeConstant = 0.5; // harmony changes slowly; smooth out flicker
  source.connect(analyser);

  const n = analyser.frequencyBinCount;
  const spectrum = new Float32Array(n);  // dB values from the analyser
  const binNote = new Int8Array(n).fill(-1);  // MIDI note per bin, -1 if unused
  const binWeight = new Float32Array(n); // how close the bin is to an exact note (0–1)
  const noteMax = new Float32Array(128); // loudest bin per semitone this frame (dB above floor)
  const chroma = new Float32Array(12);
  let levelPeak = 1e-6;

  const binHz = ctx.sampleRate / FFT_SIZE;
  for (let i = 1; i < n; i++) {
    const hz = i * binHz;
    if (hz < MIN_HZ || hz > MAX_HZ) continue;
    const midi = 69 + 12 * Math.log2(hz / 440);
    const nearest = Math.round(midi);
    // bins sitting between two notes count less than bins right on a note
    const off = Math.abs(midi - nearest);   // 0 … 0.5 semitones
    binNote[i] = nearest;
    binWeight[i] = Math.cos(off * Math.PI); // 1 on the note, 0 halfway between
  }

  function update() {
    analyser.getFloatFrequencyData(spectrum);

    // Loudest bin per semitone, not the sum: higher semitones span more bins,
    // so summing would bias toward the top of each octave. Measured in dB
    // above the floor, which is closer to how loud notes sound to us.
    noteMax.fill(0);
    let total = 0; // linear energy, for the overall loudness level
    for (let i = 0; i < spectrum.length; i++) {
      const note = binNote[i];
      if (note < 0) continue;
      const db = spectrum[i];
      total += 10 ** (db / 20);
      // only spectral peaks count; the slopes either side are leakage that
      // would otherwise light up neighbouring notes
      if (db < spectrum[i - 1] || db < spectrum[i + 1]) continue;
      const v = Math.max(0, db - DB_FLOOR) * binWeight[i];
      if (v > noteMax[note]) noteMax[note] = v;
    }

    // each pitch class takes its loudest octave, so a doubled root
    // doesn't drown out the rest of the chord
    chroma.fill(0);
    for (let note = 0; note < 128; note++) {
      const pc = note % 12;
      if (noteMax[note] > chroma[pc]) chroma[pc] = noteMax[note];
    }

    // emphasise notes that stand out above the average
    let mean = 0, max = 0;
    for (let k = 0; k < 12; k++) { mean += chroma[k]; max = Math.max(max, chroma[k]); }
    mean /= 12;
    const range = max - mean;

    // scale by overall loudness so silence doesn't look like a full chord
    levelPeak = Math.max(total, levelPeak * LEVEL_PEAK_DECAY, 1e-6);
    const level = Math.min(1, total / levelPeak);

    // tonal gate: with real notes, the loudest stands well above the average;
    // with noise or drums everything is about equal, so fade it all out
    const contrast = max > 0 ? range / max : 0;
    const tonal = Math.min(1, Math.max(0, (contrast - 0.1) / 0.3));

    for (let k = 0; k < 12; k++) {
      const rel = range > 0 ? Math.max(0, chroma[k] - mean) / range : 0;
      chroma[k] = rel ** 1.5 * level * tonal; // >1 so faint notes recede, but chord tones survive
    }
    return chroma;
  }

  return { update };
}
