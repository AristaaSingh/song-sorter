// Note-reactive neon ring visualizer. Self-contained: no imports from the app.
//
//   const viz = createVisualizer({ canvas, stream, width, height, ringRadius, center });
//   viz.setColors([[r,g,b], [r,g,b], [r,g,b]], { light: false });
//   viz.start();  viz.stop();  viz.resize(w, h, ringRadius, center);  viz.destroy();
//   const off = viz.onFrame(info => …);  // per-frame music info for other UI
//
// onFrame listeners get { strength, bands, key, bpm, energy }:
//   strength 0–1 kick this frame, bands Float32Array(24) spectrum,
//   key 'A MIN' | null, bpm | null, energy 0–1.
//
// `center` is { x, y } in CSS pixels within the canvas; defaults to the middle.
//
// `stream` is any MediaStream (or null to idle without audio). The caller owns
// the stream; destroy() only frees the visualizer's own audio engine.

import { createAudioAnalysis } from './audio.js';
import { createMusicStats } from './stats.js';

// ---- Notes around the ring ----
// Ordered by the circle of fifths, so notes that sound good together sit next
// to each other and chords make smooth shapes instead of spikes.
const FIFTHS = [0, 7, 2, 9, 4, 11, 6, 1, 8, 3, 10, 5]; // pitch class at each ring position
const NOTE_NAMES = ['C', 'C♯', 'D', 'E♭', 'E', 'F', 'F♯', 'G', 'A♭', 'A', 'B♭', 'B'];
const NOTE_ANGLES = FIFTHS.map((_, k) => -Math.PI / 2 + k * Math.PI / 6); // C at the top
const LOBE_WIDTH = 0.24;   // radians; how wide each note's bulge is
const LOBE_HEIGHT = 0.33;  // bulge height as a fraction of the ring radius

// The ring is drawn as SEG points. How much each note's lobe lifts each point
// never changes, so it's worked out once here instead of every frame.
const SEG = 144;
const SEG_ANGLES = Float32Array.from({ length: SEG }, (_, i) => -Math.PI / 2 + (i / SEG) * Math.PI * 2);
const LOBE_WEIGHTS = Float32Array.from({ length: SEG * 12 }, (_, idx) => {
  const i = Math.floor(idx / 12), k = idx % 12;
  let d = Math.abs(SEG_ANGLES[i] - NOTE_ANGLES[k]) % (Math.PI * 2);
  if (d > Math.PI) d = Math.PI * 2 - d;
  return Math.exp(-((d / LOBE_WIDTH) ** 2));
});

// Particles live in polar coordinates around the ring centre: they burst
// outward, a spring pulls them back to an orbit just outside the ring, and
// they circle it while fading. Their orbit follows the ring as it swells.
const MAX_PARTICLES = 220;

const DEFAULT_PALETTE = [[255, 43, 214], [0, 240, 255], [45, 255, 130]];

const rgba = ([r, g, b], a) => `rgba(${r},${g},${b},${a})`;

export function createVisualizer({ canvas, stream = null, width, height, ringRadius, center }) {
  const ctx = canvas.getContext('2d');
  const audio = createAudioAnalysis(stream);
  const stats = createMusicStats();
  const listeners = new Set();

  let W = 0, H = 0, dpr = 1, baseR = 122;
  let center_ = null; // null = middle of the canvas
  let palette = DEFAULT_PALETTE;
  let light = false;

  // Note colours come from the three palette colours, blended around the
  // ring (C1 → C2 → C3 → back to C1).
  const noteColors = Array.from({ length: 12 }, () => [0, 0, 0]);
  const noteLevel = new Float32Array(12); // smoothed level per ring position

  let animId = null;
  let peak = 0;       // smoothed beat strength driving the ring size
  let glitch = 0;     // decays after hard hits; drives RGB split + slice glitch
  let t = 0;          // time, for idle motion
  let twist = 0;      // sideways (tangential) displacement of ring points…
  let twistVel = 0;   // …on a spring that hi-hat/snare hits pluck
  let particles = [];
  let shocks = [];
  const radii = new Float32Array(SEG);   // reused every frame
  const angles = new Float32Array(SEG);

  function resize(w, h, r = baseR, c = center_) {
    dpr = window.devicePixelRatio || 1;
    W = w;
    H = h;
    baseR = r;
    center_ = c ?? null;
    // resizing a canvas clears and reallocates it, so only when the size changes
    if (canvas.width !== W * dpr || canvas.height !== H * dpr) {
      canvas.width = W * dpr;
      canvas.height = H * dpr;
    }
  }

  function setColors(newPalette, opts = {}) {
    palette = newPalette?.length >= 3 ? newPalette : DEFAULT_PALETTE;
    light = !!opts.light;
    for (let k = 0; k < 12; k++) {
      const pos = (k / 12) * 3;            // 0–3 around the three colours
      const from = palette[Math.floor(pos) % 3];
      const to = palette[(Math.floor(pos) + 1) % 3];
      const f = pos - Math.floor(pos);
      for (let c = 0; c < 3; c++) noteColors[k][c] = Math.round(from[c] + (to[c] - from[c]) * f);
    }
  }

  // pick a ring position weighted by how loud each note is (-1 if none)
  function pickNote() {
    let total = 0;
    for (let k = 0; k < 12; k++) total += noteLevel[k];
    if (total < 0.2) return -1;
    let r = Math.random() * total;
    for (let k = 0; k < 12; k++) { r -= noteLevel[k]; if (r <= 0) return k; }
    return 11;
  }

  function spawnParticles(strength, swirl) {
    const count = Math.round(6 + strength * 22);
    for (let i = 0; i < count; i++) {
      // launch from the sounding notes in their colours; palette colours if none
      const k = pickNote();
      const angle = k >= 0
        ? NOTE_ANGLES[k] + (Math.random() - 0.5) * LOBE_WIDTH * 2
        : Math.random() * Math.PI * 2;
      particles.push({
        angle,
        offset: 0,                                        // distance outside the ring
        vr: 3 + Math.random() * 6 * (0.5 + strength),      // outward burst speed
        orbit: 6 + Math.random() * 28,                     // resting distance outside the ring
        omega: (0.012 + Math.random() * 0.02) * swirl,     // radians per frame around the ring
        life: 1,
        decay: 0.006 + Math.random() * 0.01,               // ~1.5–3s, long enough to circle
        size: 1 + Math.random() * 2.2,
        color: k >= 0 ? [...noteColors[k]] : palette[i % 3],
      });
    }
    if (particles.length > MAX_PARTICLES) particles.splice(0, particles.length - MAX_PARTICLES);
  }

  function ringPath(cx, cy, angles, radii, dx) {
    const n = radii.length;
    ctx.beginPath();
    for (let i = 0; i <= n; i++) {
      const a = angles[i % n];
      const r = radii[i % n];
      const x = cx + dx + Math.cos(a) * r;
      const y = cy + Math.sin(a) * r;
      i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
    }
    ctx.closePath();
  }

  function frame() {
    const [C1, C2, C3] = palette;
    t += 1 / 60;

    const signals = audio.read();
    const { strength, mid, highHit, chroma } = signals;
    const music = stats.update(signals);

    // ---- beat response ----
    const target = strength ** 1.3;
    peak += (target - peak) * (target > peak ? 1.0 : 0.12);
    glitch = Math.max(glitch * 0.86, strength);

    // ---- sideways motion ----
    if (highHit > 0.3) twistVel += highHit * 0.5 * (Math.random() < 0.5 ? -1 : 1);
    twistVel += -twist * 0.25;  // spring pulls back to rest
    twistVel *= 0.82;           // damping so it settles after a few wiggles
    twist += twistVel;

    // ---- notes ----
    for (let k = 0; k < 12; k++) {
      const target = chroma[FIFTHS[k]];
      // quick to rise, slower to fade, so chords linger like they do by ear
      noteLevel[k] += (target - noteLevel[k]) * (target > noteLevel[k] ? 0.35 : 0.08);
    }

    const cx = center_ ? center_.x : W / 2;
    const cy = center_ ? center_.y : H / 2;
    const R = baseR * (1 + 0.22 * peak) + Math.sin(t * 2) * 2;

    if (strength > 0.25) spawnParticles(strength, 1 + mid * 1.5); // busier music orbits faster
    if (strength > 0.6) shocks.push({ r: R, a: 0.9 });

    // ---- render ----
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);

    ctx.globalCompositeOperation = light ? 'source-over' : 'lighter';

    // inner core glow
    const core = ctx.createRadialGradient(cx, cy, 0, cx, cy, R * 1.6);
    core.addColorStop(0, rgba(C3, 0.25 + peak * 0.35));
    core.addColorStop(0.5, rgba(C1, 0.08 + peak * 0.15));
    core.addColorStop(1, rgba(C1, 0));
    ctx.fillStyle = core;
    ctx.fillRect(0, 0, W, H);

    // shockwaves
    shocks = shocks.filter(s => s.a > 0.02);
    for (const s of shocks) {
      s.r += 3.5;
      s.a *= 0.9;
      ctx.beginPath();
      ctx.arc(cx, cy, s.r, 0, Math.PI * 2);
      ctx.strokeStyle = rgba(C2, s.a * 0.6);
      ctx.lineWidth = 1.5;
      ctx.stroke();
    }

    // ring shape: each sounding note pushes out a lobe at its position
    const lobeH = baseR * LOBE_HEIGHT;
    for (let i = 0; i < SEG; i++) {
      const a = SEG_ANGLES[i];
      let bulge = 0;
      for (let k = 0; k < 12; k++) bulge += noteLevel[k] * LOBE_WEIGHTS[i * 12 + k];
      radii[i] = R + bulge * lobeH + Math.sin(a * 6 + t * 3) * (0.8 + peak * 3);
      // tangential wiggle: points slide along the ring, by varying amounts
      angles[i] = a + twist * 0.12 * Math.sin(a * 4 + t * 2);
    }

    // note colours around the ring; silent notes stay dim
    const noteGradient = (alphaBase, alphaGain) => {
      const g = ctx.createConicGradient(-Math.PI / 2, cx, cy);
      for (let k = 0; k <= 12; k++) {
        const n = k % 12;
        g.addColorStop(k / 12, rgba(noteColors[n], alphaBase + alphaGain * noteLevel[n]));
      }
      return g;
    };

    // chromatic split in palette colours on hard hits
    if (glitch > 0.05) {
      const split = 1 + glitch * 8;
      for (const [col, dx] of [[C1, -split], [C2, split]]) {
        ringPath(cx, cy, angles, radii, dx);
        ctx.strokeStyle = rgba(col, glitch * 0.6);
        ctx.lineWidth = 2;
        ctx.stroke();
      }
    }
    ringPath(cx, cy, angles, radii, 0);
    ctx.strokeStyle = noteGradient(0.06, light ? 0.35 : 0.3);
    ctx.lineWidth = 12;
    ctx.stroke();
    ctx.strokeStyle = noteGradient(light ? 0.45 : 0.35, 0.65);
    ctx.lineWidth = 2.5;
    ctx.stroke();

    // particles
    particles = particles.filter(p => p.life > 0);
    for (const p of particles) {
      p.vr += (p.orbit - p.offset) * 0.04; // spring back toward the orbit
      p.vr *= 0.88;                         // damping, so it settles into orbit
      p.offset += p.vr;
      p.angle += p.omega;
      p.omega *= 0.997;                     // orbit slowly loses speed
      p.life -= p.decay;
      const x = cx + Math.cos(p.angle) * (R + p.offset);
      const y = cy + Math.sin(p.angle) * (R + p.offset);
      const a = Math.max(0, p.life) ** 0.7; // stays bright longer, then fades
      ctx.fillStyle = rgba(p.color, a * 0.18);
      ctx.beginPath();
      ctx.arc(x, y, p.size * 3.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = rgba(p.color, a);
      ctx.beginPath();
      ctx.arc(x, y, p.size, 0, Math.PI * 2);
      ctx.fill();
    }

    ctx.globalCompositeOperation = 'source-over';

    // note names just outside each lobe, brighter when sounding
    ctx.font = '600 10px -apple-system, BlinkMacSystemFont, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (let k = 0; k < 12; k++) {
      const lr = R + noteLevel[k] * lobeH + 16;
      const x = cx + Math.cos(NOTE_ANGLES[k]) * lr;
      const y = cy + Math.sin(NOTE_ANGLES[k]) * lr;
      ctx.fillStyle = light
        ? `rgba(0,0,0,${0.15 + noteLevel[k] * 0.7})`
        : rgba(noteColors[k], 0.18 + noteLevel[k] * 0.82);
      ctx.fillText(NOTE_NAMES[FIFTHS[k]], x, y);
    }

    // glitch: shift a horizontal slice sideways on hard hits
    if (glitch > 0.65 && Math.random() < 0.6) {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      const sliceH = Math.round((6 + Math.random() * 20) * dpr);
      const sliceY = Math.round(Math.random() * (H * dpr - sliceH));
      const shift = Math.round((Math.random() - 0.5) * 24 * glitch * dpr);
      ctx.drawImage(canvas, 0, sliceY, W * dpr, sliceH, shift, sliceY, W * dpr, sliceH);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }

    if (listeners.size) {
      const info = { strength, bands: signals.bands, ...music };
      for (const fn of listeners) fn(info);
    }

    animId = requestAnimationFrame(frame);
  }

  function onFrame(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  function start() {
    if (animId) return; // already running
    audio.resume();
    animId = requestAnimationFrame(frame);
  }

  function stop() {
    if (animId) { cancelAnimationFrame(animId); animId = null; }
    audio.suspend();
  }

  function destroy() {
    stop();
    audio.close();
  }

  resize(width, height, ringRadius, center);
  setColors(DEFAULT_PALETTE);

  return { start, stop, resize, setColors, onFrame, destroy };
}
