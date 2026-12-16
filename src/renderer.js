import { extractDominantColor, applyBackground, updatePalette, getPalette, isLightTheme } from './background.js';
import { createVisualizer } from './visualizer/index.js';
import { captureSystemAudio } from './audioCapture.js';
import { createHud, setNeonTitle } from './hud.js';
import { createTerminal } from './terminal.js';

// ---- Visualizer ----
// Created once and reused across sorting sessions, so the system-audio
// capture and audio engine are only set up a single time.
let visualizer = null;
let hud = null;

// Ring sits behind the title + playback block. The title can wrap to one or
// two lines, so this is re-measured for every song and on window resize.
// Its size scales with the window height (95px at 620px tall).
const ringRadius = () => Math.round(Math.min(150, Math.max(90, window.innerHeight * 0.153)));
function ringLayout() {
  const canvas = document.getElementById('waveform');
  const box = canvas.getBoundingClientRect();
  const top = document.getElementById('track-info').getBoundingClientRect();
  const bottom = document.getElementById('playback-controls').getBoundingClientRect();
  return {
    width: canvas.clientWidth,
    height: canvas.clientHeight,
    center: {
      x: (bottom.left + bottom.right) / 2 - box.left,
      y: (top.top + bottom.bottom) / 2 - box.top,
    },
  };
}

function layoutVisualizer() {
  if (!visualizer) return;
  const { width, height, center } = ringLayout();
  visualizer.resize(width, height, ringRadius(), center);
}

function pushVisualizerColors() {
  const palette = getPalette();
  // the HUD text and buttons use the same neon colours as the ring
  palette.forEach((c, i) => document.documentElement.style.setProperty(`--neon${i + 1}`, c.join(', ')));
  visualizer?.setColors(palette, { light: isLightTheme() });
  hud?.setColors(palette, { light: isLightTheme() });
}

async function startVisualizer() {
  if (!visualizer) {
    const stream = await captureSystemAudio();
    visualizer = createVisualizer({
      canvas: document.getElementById('waveform'),
      stream,
      ringRadius: ringRadius(),
      ...ringLayout(),
    });
    hud = createHud(visualizer);
    pushVisualizerColors();
  }
  visualizer.start();
}

window.addEventListener('resize', () => layoutVisualizer());

document.querySelectorAll('[data-sync]').forEach(b => b.addEventListener('click', syncPlaylists));
document.getElementById('jump-start-btn').addEventListener('click', jumpToStart);

// leaving the shelf brings the lyrics back
const shelfEl = document.getElementById('playlist-shelf');
shelfEl.addEventListener('mouseleave', () => terminal.showLyrics());
shelfEl.addEventListener('focusout', (e) => { if (!shelfEl.contains(e.relatedTarget)) terminal.showLyrics(); });
// vertical mouse wheel scrolls the shelf sideways
shelfEl.addEventListener('wheel', (e) => {
  if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
    shelfEl.scrollLeft += e.deltaY;
    e.preventDefault();
  }
}, { passive: false });

let tracks = [];
let currentIndex = 0;
let totalTracks = 0;
let playlists = [];

let userId = '';
let currentSource = null; // { type: 'liked' } | { type: 'playlist', id, name }

// Playback
let spotifyDeviceId = null;
let isPlaying = false;
let playStartTime = null;
let pausedAt = 0;
let trackDuration = 0;
let trackProgressTimer = null;
const PROGRESS_UPDATE_MS = 250; // the bar's CSS transition smooths between updates

// ---- UI helpers ----
function show(id) { document.getElementById(id).classList.remove('hidden'); }
function hide(id) { document.getElementById(id).classList.add('hidden'); }

let toastTimer = null;
function toast(msg, { error = false } = {}) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.toggle('error', error);
  el.classList.remove('show');
  void el.offsetWidth; // restart the show animation for back-to-back toasts
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2200);
}

function progressKey() {
  return currentSource?.type === 'liked' ? 'liked' : currentSource?.id;
}

async function saveProgress() {
  const key = progressKey();
  if (key) await window.spotify.saveProgress({ key, index: currentIndex });
}

// ---- Track progress ----
function formatTime(ms) {
  const s = Math.floor(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '00')}`;
}

// startAt: ms already played, so resuming after a pause carries on from there
function startTrackProgress(durationMs, startAt = 0) {
  trackDuration = durationMs;
  playStartTime = Date.now() - startAt;
  pausedAt = 0;
  clearInterval(trackProgressTimer);

  document.getElementById('track-time-total').textContent = formatTime(durationMs);

  function tick() {
    if (!isPlaying) return stopTrackProgress();
    const elapsed = Math.min(Date.now() - playStartTime, trackDuration);
    renderProgress(elapsed);
    if (elapsed >= trackDuration) stopTrackProgress();
  }
  tick();
  trackProgressTimer = setInterval(tick, PROGRESS_UPDATE_MS);
}

// ---- Sync with Spotify's real playback ----
// The progress bar and lyrics run on a local timer. Every few seconds this
// asks Spotify where it actually is and corrects the timer, so they stay in
// step through drift, a play request that started late, or pausing/seeking
// in the Spotify app itself.
const PLAYBACK_SYNC_MS = 3000;
const DRIFT_TOLERANCE_MS = 250;
let lastControlAt = 0;

const progressFill = document.getElementById('track-progress-fill');
const progressTime = document.getElementById('track-time-current');
function renderProgress(elapsed) {
  if (!trackDuration) return;
  progressFill.style.width = (elapsed / trackDuration) * 100 + '%';
  const text = formatTime(elapsed);
  if (progressTime.textContent !== text) progressTime.textContent = text;
}

async function syncPlayback() {
  if (playbackSkipped || document.getElementById('sorter-wrap').classList.contains('hidden')) return;
  // Spotify takes a moment to reflect our own play/pause; don't fight it
  if (Date.now() - lastControlAt < 1500) return;

  const sentAt = Date.now();
  let state;
  try { state = await window.spotify.getPlayback(); } catch { return; }
  const track = tracks[currentIndex]?.track;
  if (!state || !track || state.trackId !== track.id) return; // playing something else
  // the answer is half a round trip old
  const progress = state.progressMs + (Date.now() - sentAt) / 2;
  if (!trackDuration) trackDuration = track.duration_ms;

  if (state.isPlaying) {
    if (!isPlaying) {
      isPlaying = true;
      document.getElementById('playpause-btn').textContent = '⏸';
      startTrackProgress(trackDuration, progress);
    } else if (Math.abs(playbackPosition() - progress) > DRIFT_TOLERANCE_MS) {
      playStartTime = Date.now() - progress;
    }
  } else {
    if (isPlaying) {
      isPlaying = false;
      stopTrackProgress();
      document.getElementById('playpause-btn').textContent = '▶';
    }
    if (playStartTime == null) playStartTime = Date.now() - progress;
    pausedAt = state.progressMs;
    renderProgress(pausedAt);
  }
}
setInterval(syncPlayback, PLAYBACK_SYNC_MS);

// ms into the current song, or null if playback never started
function playbackPosition() {
  if (playStartTime == null) return null;
  return isPlaying ? Math.min(Date.now() - playStartTime, trackDuration) : pausedAt;
}

const terminal = createTerminal({ getPosition: playbackPosition });

function stopTrackProgress() {
  clearInterval(trackProgressTimer);
  trackProgressTimer = null;
}

// Spotify answers play requests with 204, 200 or 202 (accepted)
const playOk = status => status === 204 || status === 200 || status === 202;

async function togglePlayPause() {
  lastControlAt = Date.now();
  if (isPlaying) {
    await window.spotify.pausePlayback();
    isPlaying = false;
    pausedAt = Date.now() - playStartTime;
    stopTrackProgress();
  } else {
    const track = tracks[currentIndex]?.track;
    const resumeAt = pausedAt;
    // plain resume: Spotify carries on exactly where it paused
    let status = await window.spotify.play({ deviceId: spotifyDeviceId, resume: true });
    // if that fails (e.g. Spotify lost the session), start this song at the paused spot
    if (!playOk(status)) {
      status = await window.spotify.play({ deviceId: spotifyDeviceId, trackUri: track?.uri, positionMs: resumeAt });
    }
    if (!playOk(status)) { toast('Could not resume playback', { error: true }); return; }
    isPlaying = true;
    startTrackProgress(trackDuration || track?.duration_ms || 0, resumeAt);
  }
  document.getElementById('playpause-btn').textContent = isPlaying ? '⏸' : '▶';
}

// ---- Spotify modal ----
let playbackSkipped = false;

function showSpotifyModal() {
  return new Promise((resolve) => {
    show('spotify-modal-backdrop');
    document.getElementById('modal-open-btn').onclick = () => {
      hide('spotify-modal-backdrop');
      window.spotify.openSpotify();
      setTimeout(() => resolve('retry'), 3000);
    };
    document.getElementById('modal-skip-btn').onclick = () => {
      hide('spotify-modal-backdrop');
      playbackSkipped = true;
      resolve('skip');
    };
  });
}

// ---- Playback ----
async function playCurrentSong() {
  if (playbackSkipped) return;
  const track = tracks[currentIndex]?.track;
  if (!track) return;

  if (!spotifyDeviceId) {
    const data = await window.spotify.getDevices();
    const devices = data.devices || [];
    const device = devices.find(d => d.is_active) || devices[0];
    if (!device) {
      const action = await showSpotifyModal();
      if (action === 'retry') await playCurrentSong();
      return;
    }
    spotifyDeviceId = device.id;
  }

  const status = await window.spotify.play({ deviceId: spotifyDeviceId, trackUri: track.uri });
  lastControlAt = Date.now();
  isPlaying = playOk(status);
  if (isPlaying) {
    document.getElementById('playpause-btn').textContent = '⏸';
    startTrackProgress(track.duration_ms);
  }
}

// ---- Source picker ----
async function showSourcePicker() {
  hide('sorter-wrap');
  hide('done-screen');
  show('loading-screen');

  const [likedFirst, plRes, cfg] = await Promise.all([
    window.spotify.getLikedSongs({ offset: 0, limit: 1 }),
    window.spotify.getPlaylists(),
    window.spotify.getConfig(),
  ]);

  const progress = cfg.progress || {};
  const ownedPlaylists = ownPlaylists(plRes);

  hide('loading-screen');
  show('source-picker');

  const list = document.getElementById('source-list');
  list.innerHTML = '';

  const likedTotal = likedFirst.total;
  const likedDone = progress['liked'] || 0;
  list.appendChild(makeSourceItem({
    thumbHtml: '<div class="source-liked-thumb">♥</div>',
    name: 'Liked Songs',
    total: likedTotal,
    done: likedDone,
    onClick: () => startSorting({ type: 'liked' }, likedTotal),
  }));

  ownedPlaylists.forEach(pl => {
    const total = pl.tracks?.total ?? 0;
    const done = progress[pl.id] || 0;
    const imgSrc = pl.images?.[0]?.url || '';
    list.appendChild(makeSourceItem({
      thumbHtml: `<img class="source-thumb" src="${imgSrc}" alt="" />`,
      name: pl.name,
      total,
      done,
      onClick: () => startSorting({ type: 'playlist', id: pl.id, name: pl.name }, total),
    }));
  });
}

function makeSourceItem({ thumbHtml, name, total, done, onClick }) {
  const btn = document.createElement('button');
  btn.className = 'source-item';

  const pct = total > 0 ? Math.round((done / total) * 100) : 0;
  const progressHtml = done > 0
    ? `<div class="source-progress-text">${done} / ${total} sorted</div>
       <div class="source-progress-bar"><div class="source-progress-fill" style="width:${pct}%"></div></div>`
    : '';

  btn.innerHTML = `
    ${thumbHtml}
    <div class="source-info">
      <div class="source-name">${name}</div>
      <div class="source-meta">${total} songs</div>
      ${progressHtml}
    </div>
  `;
  btn.addEventListener('click', onClick);
  return btn;
}

async function startSorting(source, total) {
  currentSource = source;
  hide('source-picker');
  await loadSorter(total);
}

// ---- Init ----
async function init() {
  const cfg = await window.spotify.getConfig();
  if (!cfg.clientId || !cfg.accessToken) {
    show('setup');
    if (cfg.clientId) document.getElementById('client-id-input').value = cfg.clientId;
    return;
  }
  show('loading-screen');
  const me = await window.spotify.getMe();
  userId = me.id;
  hide('loading-screen');
  await showSourcePicker();
}

// ---- Auth ----
async function startAuth() {
  const clientId = document.getElementById('client-id-input').value.trim();
  if (!clientId) { toast('Enter your Client ID first', { error: true }); return; }
  await window.spotify.saveClientId(clientId);
  hide('setup');
  show('loading-screen');
  try {
    await window.spotify.authenticate(clientId);
    const me = await window.spotify.getMe();
    userId = me.id;
    hide('loading-screen');
    await showSourcePicker();
  } catch {
    hide('loading-screen');
    show('setup');
    toast('Auth failed — try again', { error: true });
  }
}

// ---- Load sorter ----
async function loadSorter(total) {
  show('loading-screen');
  hide('sorter-wrap');
  hide('done-screen');

  const cfg = await window.spotify.getConfig();
  const savedIndex = (cfg.progress || {})[progressKey()] || 0;
  totalTracks = total;

  const batchOffset = Math.floor(savedIndex / 50) * 50;
  const [firstBatch, plRes] = await Promise.all([
    fetchTracks(batchOffset, 50),
    window.spotify.getPlaylists(),
  ]);

  tracks = new Array(totalTracks);
  firstBatch.items.forEach((item, i) => { tracks[batchOffset + i] = item; });
  playlists = ownPlaylists(plRes);

  hide('loading-screen');

  if (totalTracks === 0) {
    document.getElementById('done-msg').textContent = 'No songs found.';
    show('done-screen');
    return;
  }

  if (savedIndex >= totalTracks) {
    document.getElementById('done-msg').textContent = 'All songs in this playlist have been sorted! 🎉';
    show('done-screen');
    return;
  }

  currentIndex = savedIndex;
  renderPlaylists();
  showSong(currentIndex);
  show('sorter-wrap');
  startVisualizer();
  playCurrentSong();
}

async function fetchTracks(offset, limit) {
  if (currentSource.type === 'liked') {
    return window.spotify.getLikedSongs({ offset, limit });
  } else {
    return window.spotify.getPlaylistTracks({ playlistId: currentSource.id, offset, limit });
  }
}

// ---- Render song ----
async function ensureTrack(index) {
  if (tracks[index]) return;
  const batchOffset = Math.floor(index / 50) * 50;
  const batch = await fetchTracks(batchOffset, 50);
  batch.items.forEach((item, i) => { tracks[batchOffset + i] = item; });
}

function showSong(index) {
  document.getElementById('progress-label').textContent =
    `TRK ${String(index + 1).padStart(3, '0')} / ${String(totalTracks).padStart(3, '0')}`;

  const item = tracks[index];
  if (!item) return;
  const track = item.track;

  terminal.setTrack(track);
  const nameEl = document.getElementById('track-name');
  setNeonTitle(nameEl, track.name);
  nameEl.classList.remove('glitch');
  void nameEl.offsetWidth; // restart the glitch-in animation
  nameEl.classList.add('glitch');
  document.getElementById('artist-name').textContent = track.artists.map(a => a.name).join(', ');
  document.getElementById('album-name').textContent = track.album.name;
  layoutVisualizer(); // title height may have changed

  const img = track.album.images[0];
  const imgEl = document.getElementById('album-art');
  imgEl.onload = () => {
    applyBackground(extractDominantColor(imgEl));
    updatePalette(imgEl);
    pushVisualizerColors();
  };
  imgEl.src = img ? img.url : '';
  // copies used for the hologram's RGB split
  document.querySelectorAll('.art-ghost').forEach(g => { g.src = imgEl.src ? img.url : ''; });
}

// only playlists the user owns can be added to
function ownPlaylists(res) {
  return (res?.items || []).filter(p => p?.owner?.id === userId);
}

// Re-load playlists from Spotify (picks up ones created, renamed or deleted
// in the Spotify app). Manual, via the Sync button, so it's one request batch
// when wanted rather than on every song.
async function syncPlaylists() {
  const btns = [...document.querySelectorAll('[data-sync]')];
  if (btns.some(b => b.disabled)) return; // already syncing
  // vertical buttons have .en/.ja spans; the header one is plain text
  const busy = [];
  btns.forEach(b => {
    const en = b.querySelector('.en') || b;
    const ja = b.querySelector('.ja');
    busy.push([en, en.textContent], ja && [ja, ja.textContent]);
    en.textContent = en === b ? '⟳ SYNCING' : 'SYNCING';
    if (ja) ja.textContent = '同期中'; // "syncing"
    b.disabled = true;
    b.classList.add('busy');
  });
  try {
    const before = new Set(playlists.map(p => p.id));
    playlists = ownPlaylists(await window.spotify.getPlaylists());
    terminal.forgetPlaylist(); // song lists may have changed too
    renderPlaylists();
    const now = new Set(playlists.map(p => p.id));
    const added = [...now].filter(id => !before.has(id)).length;
    const removed = [...before].filter(id => !now.has(id)).length;
    const parts = [added && `${added} added`, removed && `${removed} removed`].filter(Boolean);
    toast(parts.length ? `Playlists synced: ${parts.join(', ')}` : 'Playlists up to date');
  } catch (e) {
    toast('Sync failed', { error: true });
  } finally {
    busy.forEach(entry => { if (entry) entry[0].textContent = entry[1]; });
    btns.forEach(b => {
      b.disabled = false;
      b.classList.remove('busy');
    });
  }
}

function renderPlaylists() {
  const shelf = document.getElementById('playlist-shelf');
  shelf.replaceChildren();
  playlists.forEach(pl => {
    const btn = document.createElement('button');
    btn.className = 'shelf-cover';
    btn.title = pl.name;
    const imgUrl = pl.images?.[0]?.url;
    if (imgUrl) {
      const img = document.createElement('img');
      img.src = imgUrl;
      img.alt = '';
      btn.append(img);
    } else {
      const initials = document.createElement('span');
      initials.className = 'initials';
      initials.textContent = pl.name.split(/\s+/).map(w => w[0]).join('').slice(0, 2).toUpperCase() || '♪';
      btn.append(initials);
    }
    btn.addEventListener('mouseenter', () => terminal.showPlaylist(pl));
    btn.addEventListener('focus', () => terminal.showPlaylist(pl));
    btn.addEventListener('click', () => addToPlaylist(pl.id, pl.name));
    shelf.append(btn);
  });
}

function albumArtAsBase64() {
  const imgEl = document.getElementById('album-art');
  if (!imgEl.src) return null;
  const c = document.createElement('canvas');
  c.width = 300; c.height = 300;
  c.getContext('2d').drawImage(imgEl, 0, 0, 300, 300);
  return c.toDataURL('image/jpeg', 0.85);
}

// ---- Actions ----
async function addToPlaylist(playlistId, playlistName) {
  const track = tracks[currentIndex]?.track;
  if (!track) return;
  await window.spotify.addToPlaylist({ playlistId, trackUri: track.uri });
  terminal.forgetPlaylist(playlistId); // its song stream is out of date now
  toast(`Added to ${playlistName}`);
  await nextSong();
}

function showConfirmModal(message, { title = 'Create new playlist?', confirm = 'Create & Add' } = {}) {
  return new Promise((resolve) => {
    document.getElementById('confirm-modal-title').textContent = title;
    document.getElementById('confirm-modal-yes').textContent = confirm;
    document.getElementById('confirm-modal-msg').textContent = message;
    show('confirm-modal-backdrop');
    document.getElementById('confirm-modal-yes').onclick = () => {
      hide('confirm-modal-backdrop');
      resolve(true);
    };
    document.getElementById('confirm-modal-no').onclick = () => {
      hide('confirm-modal-backdrop');
      resolve(false);
    };
  });
}

async function createAndAdd() {
  const name = document.getElementById('new-playlist-input').value.trim();
  if (!name) { toast('Enter a playlist name', { error: true }); return; }

  const confirmed = await showConfirmModal(`Create "${name}" and add the current song to it?`);
  if (!confirmed) return;

  const newPl = await window.spotify.createPlaylist(name);
  if (newPl.id) {
    try {
      const base64 = albumArtAsBase64();
      if (base64) {
        await window.spotify.setPlaylistCover({ playlistId: newPl.id, imageBase64: base64 });
        newPl.images = [{ url: document.getElementById('album-art').src }];
      }
    } catch (e) { /* cover upload is best-effort */ }
  }
  playlists.unshift(newPl);
  renderPlaylists();
  document.getElementById('new-playlist-input').value = '';
  await addToPlaylist(newPl.id, newPl.name);
}

async function nextSong() {
  currentIndex++;
  await saveProgress();

  if (currentIndex >= totalTracks) {
    visualizer?.stop();
    stopTrackProgress();
    hide('sorter-wrap');
    document.getElementById('done-msg').textContent = 'All done! 🎉';
    show('done-screen');
    return;
  }

  await ensureTrack(currentIndex);
  showSong(currentIndex);
  playCurrentSong();
}

// Back to the first song in the list. Asks first, since it also moves the
// saved place in the list back to song 1.
async function jumpToStart() {
  if (currentIndex === 0) { toast('Already on song 1'); return; }
  const ok = await showConfirmModal(
    `You're on song ${currentIndex + 1} of ${totalTracks}. Your saved place will move back to song 1.`,
    { title: 'Jump back to song 1?', confirm: 'Jump to song 1' });
  if (!ok) return;
  currentIndex = 0;
  await saveProgress();
  await ensureTrack(0);
  showSong(0);
  playCurrentSong();
}

async function previousSong() {
  if (currentIndex <= 0) return;
  currentIndex--;
  await saveProgress();
  await ensureTrack(currentIndex);
  showSong(currentIndex);
  playCurrentSong();
}

// ---- Event listeners ----
document.getElementById('auth-btn').addEventListener('click', startAuth);
document.getElementById('playpause-btn').addEventListener('click', togglePlayPause);
document.getElementById('prev-btn').addEventListener('click', previousSong);
document.getElementById('next-btn').addEventListener('click', nextSong);
document.getElementById('create-add-btn').addEventListener('click', createAndAdd);
document.getElementById('sort-another-btn').addEventListener('click', () => {
  hide('done-screen');
  showSourcePicker();
});
document.getElementById('new-playlist-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') createAndAdd();
});

init().catch(err => {
  document.body.style.cssText = 'display:flex;align-items:center;justify-content:center;';
  document.body.innerHTML = `<pre style="color:#e74c3c;padding:24px;font-size:12px;white-space:pre-wrap">${err.stack || err}</pre>`;
});
