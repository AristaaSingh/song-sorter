// The app's one clock for the current song. Everything that needs to know
// where the song is (progress bar, play/pause button, lyrics) reads it from
// here, and everything that changes playback (play, pause, replay, next song,
// syncing with Spotify) tells it what happened. Nothing else keeps its own
// copy of the position.
//
// Spotify is the real authority; this is the app's estimate between checks.
// It stores where the song was at a known moment and, while playing, counts
// forward from there.
//
//   const clock = createPlaybackClock();
//   clock.load(trackId, durationMs);   // new song: not started yet
//   clock.play(fromMs);  clock.pause();
//   clock.correct(ms, isPlaying);      // Spotify says this is where it really is
//   clock.position();                  // ms into the song, or null if never started
//   const off = clock.subscribe(() => …); // after any change of state or jump

const DRIFT_TOLERANCE_MS = 250;

export function createPlaybackClock() {
  let trackId = null;
  let duration = 0;
  let playing = false;
  let anchorPos = null;  // ms into the song at anchorTime; null = not started
  let anchorTime = 0;
  const listeners = new Set();

  const emit = () => { for (const fn of listeners) fn(); };

  function setAnchor(pos, isPlaying) {
    anchorPos = Math.max(0, pos);
    anchorTime = Date.now();
    playing = isPlaying;
    emit();
  }

  function position() {
    if (anchorPos == null) return null;
    const pos = playing ? anchorPos + (Date.now() - anchorTime) : anchorPos;
    return duration ? Math.min(pos, duration) : pos;
  }

  return {
    load(id, durationMs) {
      trackId = id;
      duration = durationMs || 0;
      playing = false;
      anchorPos = null;
      emit();
    },
    play(fromMs = position() ?? 0) { setAnchor(fromMs, true); },
    pause() { setAnchor(position() ?? 0, false); },
    correct(ms, isPlaying) {
      const pos = position();
      const off = pos == null || Math.abs(pos - ms) > DRIFT_TOLERANCE_MS;
      if (off || isPlaying !== playing) setAnchor(ms, isPlaying);
    },
    position,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    get isPlaying() { return playing; },
    get duration() { return duration; },
    get trackId() { return trackId; },
  };
}
