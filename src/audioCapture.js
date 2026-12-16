// Captures the Mac's system audio (what Spotify is playing) via Electron's
// desktop capturer. Returns a MediaStream, or null if capture isn't available
// (e.g. Screen Recording permission not granted).
export async function captureSystemAudio() {
  try {
    const sources = await window.spotify.getDesktopSources();
    if (!sources?.length) return null;

    const desktop = { chromeMediaSource: 'desktop', chromeMediaSourceId: sources[0].id };
    // Chromium requires a video track to capture desktop audio; drop it straight away
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { mandatory: desktop },
      video: { mandatory: desktop },
    });
    stream.getVideoTracks().forEach(t => t.stop());
    return stream;
  } catch (e) {
    console.warn('Audio capture unavailable:', e.message);
    return null;
  }
}
