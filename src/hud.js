// Cyberpunk HUD around the song info, driven by the visualizer's per-frame
// music info: key/tempo/energy readouts, a segmented spectrum meter, the
// beat-lit panel edge and the holographic album art.

const COLS = 24;   // matches the visualizer's band count
const ROWS = 8;
const GAP = 2;     // px between segments

const $ = id => document.getElementById(id);

export function createHud(visualizer) {
  // only these use --beat; setting it on a parent would restyle the whole screen
  const beatEls = [$('now-panel'), $('kana-rail')];
  const artPane = $('art-pane');
  const keyEl = $('ro-key'), bpmEl = $('ro-bpm'), nrgEl = $('ro-nrg');
  const canvas = $('spectrum');
  const ctx = canvas.getContext('2d');

  let colors = { lit: 'rgb(0,240,255)', hot: 'rgb(255,43,214)', dim: 'rgba(255,255,255,0.08)' };
  const levels = new Float32Array(COLS);
  let beat = 0;
  let beatShown = '';
  let kickTimer = null;
  let cssW = 0, cssH = 0; // spectrum size, measured on resize, not every frame
  let shown = {};

  // only touch the DOM when the text actually changes
  const setText = (el, name, text) => {
    if (shown[name] !== text) { el.textContent = text; shown[name] = text; }
  };

  new ResizeObserver(([entry]) => {
    const dpr = window.devicePixelRatio || 1;
    cssW = entry.contentRect.width;
    cssH = entry.contentRect.height;
    canvas.width = Math.round(cssW * dpr);
    canvas.height = Math.round(cssH * dpr);
  }).observe(canvas);

  function drawSpectrum(bands) {
    const w = cssW, h = cssH;
    if (!w || !h) return;
    ctx.setTransform(canvas.width / w, 0, 0, canvas.height / h, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const cw = (w - GAP * (COLS - 1)) / COLS;
    const ch = (h - GAP * (ROWS - 1)) / ROWS;
    for (let c = 0; c < COLS; c++) {
      // analyser bytes sit roughly in 0.25–0.85 for music; stretch that to 0–1
      const v = Math.min(1, Math.max(0, (bands[c] - 0.25) / 0.6));
      levels[c] = v > levels[c] ? v : levels[c] * 0.88; // jump up, fall gently
      const lit = Math.round(levels[c] * ROWS);
      const x = c * (cw + GAP);
      for (let r = 0; r < ROWS; r++) {
        const y = h - (r + 1) * ch - r * GAP;
        ctx.fillStyle = r < lit ? (r >= ROWS - 2 ? colors.hot : colors.lit) : colors.dim;
        ctx.fillRect(x, y, cw, ch);
      }
    }
  }

  visualizer.onFrame(({ strength, bands, key, bpm, energy }) => {
    // 10: panel edge (and the katakana rail) light up on kicks and fade out
    beat = Math.max(beat * 0.9, strength);
    const value = beat < 0.005 ? '0' : beat.toFixed(2);
    if (value !== beatShown) {
      beatShown = value;
      for (const el of beatEls) el.style.setProperty('--beat', value);
    }

    // 04: RGB split on the art for hard kicks (always on)
    if (strength > 0.5) {
      artPane.classList.add('kick');
      clearTimeout(kickTimer);
      kickTimer = setTimeout(() => artPane.classList.remove('kick'), 90);
    }

    // 03: readouts + spectrum
    setText(keyEl, 'key', key ?? '—');
    setText(bpmEl, 'bpm', bpm ? String(bpm) : '—');
    const bars = Math.round(Math.min(1, energy) * 5);
    setText(nrgEl, 'nrg', '▮'.repeat(bars) + '▯'.repeat(5 - bars));
    drawSpectrum(bands);
  });

  // 04: art tilts toward the mouse while hovered
  artPane.addEventListener('mousemove', e => {
    const r = artPane.getBoundingClientRect();
    const x = (e.clientX - r.left) / r.width - 0.5;
    const y = (e.clientY - r.top) / r.height - 0.5;
    artPane.style.setProperty('--tilt-x', `${x * 10}deg`);
    artPane.style.setProperty('--tilt-y', `${-y * 10}deg`);
  });
  artPane.addEventListener('mouseleave', () => {
    artPane.style.setProperty('--tilt-x', '0deg');
    artPane.style.setProperty('--tilt-y', '0deg');
  });

  function setColors(palette, { light = false } = {}) {
    const [n1, n2] = palette;
    colors = {
      lit: `rgb(${n2.join(',')})`,
      hot: `rgb(${n1.join(',')})`,
      dim: light ? 'rgba(0,0,0,0.08)' : 'rgba(255,255,255,0.08)',
    };
  }

  return { setColors };
}

// 05: the title as a neon sign, with one letter that's on the fritz
export function setNeonTitle(el, text) {
  el.textContent = '';
  const tube = document.createElement('span');
  tube.className = 'neon';
  const letters = [...text].map((c, i) => [c, i]).filter(([c]) => /\p{L}|\p{N}/u.test(c));
  const deadAt = letters.length > 3 ? letters[Math.floor(Math.random() * letters.length)][1] : -1;
  const chars = [...text];
  if (deadAt < 0) {
    tube.textContent = text;
  } else {
    tube.append(chars.slice(0, deadAt).join(''));
    const dead = document.createElement('span');
    dead.className = 'dead';
    dead.textContent = chars[deadAt];
    tube.append(dead, chars.slice(deadAt + 1).join(''));
  }
  el.append(tube);
}
