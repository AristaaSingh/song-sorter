import { initAudio, getOnsetStrength, getTexture } from './audioAnalyser.js';
import { getPalette, isLightTheme } from './background.js';

// Neon colours pulled from the album art each frame (see updatePalette)
let C1, C2, C3;

let animId = null;
let peak = 0;       // smoothed beat strength driving the ring size
let glitch = 0;     // decays after hard hits; drives RGB split + slice glitch
let t = 0;          // time, for idle motion
let spin = 0;       // rotation of the wobble pattern, driven by mid-range loudness
let twist = 0;      // sideways (tangential) displacement of ring points…
let twistVel = 0;   // …on a spring that hi-hat/snare hits pluck
let particles = [];
let shocks = [];

let W = 0, H = 0, dpr = 1;
let artR = 100;     // half the album art size; the ring sits just outside it

export async function initWaveform() {
  const canvas = document.getElementById('waveform');
  const stage = document.getElementById('stage');
  const art = document.getElementById('album-art-wrap');
  dpr = window.devicePixelRatio || 1;
  W = stage.clientWidth || 600;
  H = stage.clientHeight || 300;
  artR = (art.clientWidth || 200) / 2;
  canvas.width = W * dpr;
  canvas.height = H * dpr;
  await initAudio();
  draw();
}

export function stopWaveform() {
  if (animId) { cancelAnimationFrame(animId); animId = null; }
}

const rgba = ([r, g, b], a) => `rgba(${r},${g},${b},${a})`;

function spawnParticles(strength, cx, cy, radius, swirl) {
  const count = Math.round(6 + strength * 26);
  const palette = [C1, C2, C3];
  for (let i = 0; i < count; i++) {
    const angle = Math.random() * Math.PI * 2;
    const speed = 2 + Math.random() * 6 * (0.5 + strength);
    particles.push({
      x: cx + Math.cos(angle) * radius,
      y: cy + Math.sin(angle) * radius,
      // outward burst + tangential swirl in the spin direction
      vx: Math.cos(angle) * speed - Math.sin(angle) * swirl,
      vy: Math.sin(angle) * speed + Math.cos(angle) * swirl,
      life: 1,
      decay: 0.015 + Math.random() * 0.025,
      size: 1 + Math.random() * 2.2,
      color: palette[i % palette.length],
    });
  }
}

function drawGrid(ctx, light) {
  // receding vaporwave floor grid below the horizon
  const horizon = H * 0.7;
  ctx.strokeStyle = rgba(C1, light ? 0.18 : 0.22);
  ctx.lineWidth = 1;
  ctx.beginPath();
  // horizontal lines, scrolling toward the viewer
  const scroll = (t * 0.6) % 1;
  for (let i = 0; i < 8; i++) {
    const p = (i + scroll) / 8;
    const y = horizon + (H - horizon) * p * p;
    ctx.moveTo(0, y);
    ctx.lineTo(W, y);
  }
  // vertical lines converging at the vanishing point
  const vx = W / 2;
  for (let i = -10; i <= 10; i++) {
    ctx.moveTo(vx + i * 12, horizon);
    ctx.lineTo(vx + i * W * 0.12, H);
  }
  ctx.stroke();
}

function ringPath(ctx, cx, cy, angles, radii, dx) {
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

function draw() {
  const canvas = document.getElementById('waveform');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  const light = isLightTheme();
  [C1, C2, C3] = getPalette();

  t += 1 / 60;

  // ---- beat response ----
  const strength = getOnsetStrength() ?? 0;
  const target = strength ** 1.3;
  peak += (target - peak) * (target > peak ? 1.0 : 0.12);
  glitch = Math.max(glitch * 0.86, strength);

  // ---- sideways motion ----
  const { mid, highHit } = getTexture();
  spin += 0.004 + mid * 0.03;
  if (highHit > 0.3) twistVel += highHit * 0.5 * (Math.random() < 0.5 ? -1 : 1);
  twistVel += -twist * 0.25;  // spring pulls back to rest
  twistVel *= 0.82;           // damping so it settles after a few wiggles
  twist += twistVel;

  const cx = W / 2;
  const cy = H / 2;
  const baseR = artR * 1.22;
  const R = baseR * (1 + 0.22 * peak) + Math.sin(t * 2) * 2;

  if (strength > 0.25) spawnParticles(strength, cx, cy, R, 0.6 + mid * 3);
  if (strength > 0.6) shocks.push({ r: R, a: 0.9 });

  // ---- render ----
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);
  drawGrid(ctx, light);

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

  // wobbly ring radii (shared by every colour pass this frame)
  const SEG = 96;
  const radii = new Array(SEG);
  const angles = new Array(SEG);
  for (let i = 0; i < SEG; i++) {
    const a = (i / SEG) * Math.PI * 2;
    const pa = a + spin; // wobble pattern travels around the ring
    radii[i] = R
      + Math.sin(pa * 6 + t * 3) * (1 + peak * 6)
      + Math.sin(pa * 11 - t * 5) * peak * 4;
    // tangential wiggle: points slide along the ring, by varying amounts
    angles[i] = a + twist * 0.12 * Math.sin(a * 4 + t * 2);
  }

  // chromatic-aberration ring: one album colour per pass, split sideways
  const split = 1 + glitch * 8;
  const passes = [[C1, -split], [C2, split], [C3, 0]];
  for (const [col, dx] of passes) {
    ringPath(ctx, cx, cy, angles, radii, dx);
    ctx.strokeStyle = rgba(col, light ? 0.25 : 0.18);
    ctx.lineWidth = 10;
    ctx.stroke();
    ctx.strokeStyle = rgba(col, light ? 0.9 : 0.85);
    ctx.lineWidth = 2;
    ctx.stroke();
  }

  // particles
  particles = particles.filter(p => p.life > 0);
  for (const p of particles) {
    p.x += p.vx;
    p.y += p.vy;
    p.vx *= 0.96;
    p.vy *= 0.96;
    p.life -= p.decay;
    const a = Math.max(0, p.life);
    ctx.fillStyle = rgba(p.color, a * 0.18);
    ctx.beginPath();
    ctx.arc(p.x, p.y, p.size * 3.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = rgba(p.color, a);
    ctx.beginPath();
    ctx.arc(p.x, p.y, p.size, 0, Math.PI * 2);
    ctx.fill();
  }

  ctx.globalCompositeOperation = 'source-over';

  // glitch: shift a horizontal slice sideways on hard hits
  if (glitch > 0.65 && Math.random() < 0.6) {
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    const sliceH = Math.round((6 + Math.random() * 20) * dpr);
    const sliceY = Math.round(Math.random() * (H * dpr - sliceH));
    const shift = Math.round((Math.random() - 0.5) * 24 * glitch * dpr);
    ctx.drawImage(canvas, 0, sliceY, W * dpr, sliceH, shift, sliceY, W * dpr, sliceH);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  // CRT scanlines
  ctx.fillStyle = light ? 'rgba(0,0,0,0.04)' : 'rgba(0,0,0,0.18)';
  for (let y = 0; y < H; y += 3) ctx.fillRect(0, y, W, 1);

  animId = requestAnimationFrame(draw);
}
