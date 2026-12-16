// Slow-moving facts about the song, for the HUD readouts: musical key, tempo
// and energy. Built from the per-frame signals the analysers already produce.

// Krumhansl–Kessler key profiles: how strongly each scale degree is heard
// in major and minor keys. The song's average note mix is correlated with
// all 24 rotations; the best match is the key.
const MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const MINOR = [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];
const MAJOR_NAMES = ['C', 'D♭', 'D', 'E♭', 'E', 'F', 'F♯', 'G', 'A♭', 'A', 'B♭', 'B'];
const MINOR_NAMES = ['C', 'C♯', 'D', 'E♭', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'B♭', 'B'];

const CHROMA_AVG = 1 / (60 * 6);  // ~6s memory, so the key doesn't flip on every chord
const MIN_KEY_CORR = 0.35;        // below this, too ambiguous to name a key
const MIN_BEAT = 0.2;             // only clear kicks count toward tempo
const MAX_INTERVALS = 16;
const TEMPO_TIMEOUT_MS = 3000;    // no kicks for this long → no tempo
const ENERGY_PEAK_DECAY = 0.999;

function correlate(a, profile, shift) {
  let ma = 0, mp = 0;
  for (let i = 0; i < 12; i++) { ma += a[i]; mp += profile[i]; }
  ma /= 12; mp /= 12;
  let num = 0, da = 0, dp = 0;
  for (let i = 0; i < 12; i++) {
    const x = a[(i + shift) % 12] - ma;
    const y = profile[i] - mp;
    num += x * y; da += x * x; dp += y * y;
  }
  return da > 0 ? num / Math.sqrt(da * dp) : 0;
}

const median = arr => {
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
};

// update(frame) takes { strength, bands, chroma } once per frame and returns
// { key: 'A MIN' | null, bpm: number | null, energy: 0–1 }.
export function createMusicStats() {
  const avgChroma = new Float32Array(12);
  const intervals = [];
  let lastBeatAt = 0;
  let energy = 0, energyPeak = 0.01;
  let key = null;
  let frameCount = 0;

  function findKey() {
    let total = 0;
    for (let i = 0; i < 12; i++) total += avgChroma[i];
    if (total < 0.05) return null; // nothing tonal heard recently
    let best = MIN_KEY_CORR, found = null;
    for (let root = 0; root < 12; root++) {
      const maj = correlate(avgChroma, MAJOR, root);
      const min = correlate(avgChroma, MINOR, root);
      if (maj > best) { best = maj; found = `${MAJOR_NAMES[root]} MAJ`; }
      if (min > best) { best = min; found = `${MINOR_NAMES[root]} MIN`; }
    }
    return found;
  }

  function bpm(now) {
    if (intervals.length < 4 || now - lastBeatAt > TEMPO_TIMEOUT_MS) return null;
    let b = 60000 / median(intervals);
    // fold into a typical range: kicks on every other beat read as half tempo
    while (b < 80) b *= 2;
    while (b > 175) b /= 2;
    return Math.round(b);
  }

  function update({ strength, bands, chroma }) {
    const now = performance.now();

    for (let i = 0; i < 12; i++) avgChroma[i] += (chroma[i] - avgChroma[i]) * CHROMA_AVG;
    // the key only needs checking a few times a second
    if (++frameCount % 15 === 0) key = findKey();

    if (strength > MIN_BEAT) {
      const gap = now - lastBeatAt;
      if (lastBeatAt && gap > 250 && gap < 1500) {
        intervals.push(gap);
        if (intervals.length > MAX_INTERVALS) intervals.shift();
      }
      lastBeatAt = now;
    }

    let loud = 0;
    for (let i = 0; i < bands.length; i++) loud += bands[i];
    loud /= bands.length || 1;
    energy += (loud - energy) * 0.05;
    energyPeak = Math.max(energy, energyPeak * ENERGY_PEAK_DECAY, 0.01);

    return { key, bpm: bpm(now), energy: energy / energyPeak };
  }

  return { update };
}
