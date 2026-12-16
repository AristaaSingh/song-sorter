import { createBeatDetector } from './beat.js';
import { createChromaDetector } from './chroma.js';

const SILENT = { strength: 0, mid: 0, highHit: 0, bands: new Float32Array(24), chroma: new Float32Array(12) };

// Runs beat and note detection on any MediaStream (system audio, mic, a
// <video>.captureStream(), …). Pass null to get a silent analysis, which keeps
// the visual idling when no audio is available.
//
// read() → { strength, mid, highHit, bands, chroma }; call it once per frame.
export function createAudioAnalysis(stream) {
  if (!stream) {
    return { read: () => SILENT, suspend() {}, resume() {}, close() {} };
  }

  const ctx = new AudioContext({ latencyHint: 'interactive', sampleRate: 44100 });
  const source = ctx.createMediaStreamSource(stream);
  const beat = createBeatDetector(ctx, source);
  const chroma = createChromaDetector(ctx, source);

  return {
    read: () => ({ ...beat.update(), chroma: chroma.update() }),
    suspend: () => ctx.suspend(),  // stop processing while hidden, without losing setup
    resume: () => ctx.resume(),
    close: () => ctx.close(),      // frees the audio engine; the stream belongs to the caller
  };
}
