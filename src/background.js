let lightTheme = false;
let palette = [[255, 43, 214], [0, 240, 255], [45, 255, 130]];

export function isLightTheme() { return lightTheme; }
export function getPalette() { return palette; }

// Both colour functions below read the same cover, so its pixels are sampled
// once (50x50) and reused for the second call.
let sampled = { src: null, data: null };
function samplePixels(img) {
  if (sampled.src !== img.src) {
    const canvas = document.createElement('canvas');
    canvas.width = 50; canvas.height = 50;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(img, 0, 0, 50, 50);
    sampled = { src: img.src, data: ctx.getImageData(0, 0, 50, 50).data };
  }
  return sampled.data;
}

function rgbToHsl(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h;
  if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  return [h * 60, s, l];
}

function hslToRgb(h, s, l) {
  const k = n => (n + h / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = n => l - a * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1));
  return [Math.round(f(0) * 255), Math.round(f(8) * 255), Math.round(f(4) * 255)];
}

// Picks up to 3 distinct hues from the album art and pushes them to neon
// (high saturation, bright) for the visualizer.
export function updatePalette(img) {
  try {
    const data = samplePixels(img);

    // 24 hue buckets, weighted by saturation so vivid colours win
    const buckets = Array.from({ length: 24 }, () => ({ weight: 0, h: 0 }));
    for (let i = 0; i < data.length; i += 4) {
      const [h, s, l] = rgbToHsl(data[i], data[i + 1], data[i + 2]);
      if (s < 0.2 || l < 0.12 || l > 0.92) continue;
      const b = buckets[Math.floor(h / 15) % 24];
      b.weight += s;
      b.h += h * s;
    }

    const picked = [];
    for (const b of [...buckets].sort((x, y) => y.weight - x.weight)) {
      if (b.weight === 0 || picked.length === 3) break;
      const hue = b.h / b.weight;
      const distinct = picked.every(p => {
        const diff = Math.abs(p - hue);
        return Math.min(diff, 360 - diff) > 35;
      });
      if (distinct) picked.push(hue);
    }

    // fill gaps (e.g. monochrome covers) with neon offsets of the main hue
    const base = picked[0] ?? 300;
    const offsets = [0, 150, 210];
    while (picked.length < 3) picked.push((base + offsets[picked.length]) % 360);

    palette = picked.map(h => hslToRgb(h, 1, 0.6));
  } catch { /* keep previous palette */ }
}

export function extractDominantColor(img) {
  try {
    const data = samplePixels(img);

    let bestR = 0, bestG = 0, bestB = 0, bestScore = -1;
    for (let i = 0; i < data.length; i += 12) {
      const r = data[i], g = data[i+1], b = data[i+2];
      const brightness = (r + g + b) / 3;
      if (brightness < 25 || brightness > 230) continue;
      const max = Math.max(r, g, b), min = Math.min(r, g, b);
      const saturation = max === 0 ? 0 : (max - min) / max;
      if (saturation > bestScore) {
        bestScore = saturation; bestR = r; bestG = g; bestB = b;
      }
    }
    return bestScore >= 0 ? { r: bestR, g: bestG, b: bestB } : null;
  } catch { return null; }
}

export function applyBackground(color) {
  if (!color) {
    document.body.style.background = '#0a0a0a';
    document.body.classList.remove('theme-light');
    return;
  }

  const { r, g, b } = color;
  const lerp = (a, b, t) => Math.round(a + (b - a) * t);
  const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  const bright = luminance > 0.55;
  lightTheme = bright;
  document.body.classList.toggle('theme-light', bright);

  let bgGrad;

  if (bright) {
    const lf = 248;
    const floor = [lerp(r, lf, 0.82), lerp(g, lf, 0.82), lerp(b, lf, 0.82)];
    const lo    = [lerp(r, lf, 0.65), lerp(g, lf, 0.65), lerp(b, lf, 0.65)];
    // soft pastel base; the album art and ring carry the colour
    bgGrad = `radial-gradient(ellipse 110% 100% at 75% 35%,
      rgb(${lo}) 0%,
      rgb(${floor}) 100%)`;
  } else {
    const fr = 8, fg = 6, fb = 8;
    const dr  = lerp(r, fr, 0.93), dg  = lerp(g, fg, 0.93), db  = lerp(b, fb, 0.93);
    const lr2 = lerp(r, fr, 0.80), lg2 = lerp(g, fg, 0.80), lb2 = lerp(b, fb, 0.80);
    // dim tinted base; the album art and ring carry the colour
    bgGrad = `radial-gradient(ellipse 110% 100% at 75% 35%,
      rgb(${lr2},${lg2},${lb2}) 0%,
      rgb(${dr},${dg},${db}) 100%)`;
  }

  document.body.style.background = bgGrad;
}
