// Terminal panel under the playlist shelf.
//  - Default: the current song's lyrics from LRCLIB. Time-synced lyrics follow
//    playback, with the current line lit; plain lyrics scroll with the song.
//  - While a playlist cover is hovered: that playlist's name, song count and a
//    looping data stream of its songs.
//
//   const term = createTerminal({ getPosition });  // ms into the song, or null
//   term.setTrack(spotifyTrack);  term.showPlaylist(pl);  term.showLyrics();
//   term.forgetPlaylist(id?);     // after adding a song or a sync, so streams refresh

const STREAM_SONGS = 20;
const HOVER_DELAY_MS = 140;   // don't fetch every cover the mouse sweeps across
const LYRIC_LEAD_MS = 150;    // light a line slightly early, it reads better
const CURRENT_LINE_AT = 0.38; // where the current line sits, as a fraction of the height

const $ = id => document.getElementById(id);
const pad2 = n => String(n).padStart(2, '0');

// "[01:23.45] words" → [{ t: 83450, text: 'words' }], sorted by time.
// A line can carry several timestamps when it repeats.
export function parseLrc(lrc) {
  const lines = [];
  for (const raw of lrc.split('\n')) {
    const stamps = [...raw.matchAll(/\[(\d+):(\d+(?:\.\d+)?)\]/g)];
    if (!stamps.length) continue;
    const text = raw.replace(/\[[^\]]*\]/g, '').trim() || '♪';
    for (const [, m, s] of stamps) lines.push({ t: (Number(m) * 60 + Number(s)) * 1000, text });
  }
  return lines.sort((a, b) => a.t - b.t);
}

export function createTerminal({ getPosition }) {
  const titleEl = $('term-title');
  const metaEl = $('term-meta');
  const body = $('term-body');

  const lyricsCache = new Map(); // track id → lyrics
  const songsCache = new Map();  // playlist id → song lines

  let mode = 'lyrics';
  let track = null;
  let lyrics = { kind: 'none' };  // kind: loading | synced | plain | instrumental | none
  let linesEl = null;             // scrolling container of lyric lines
  let lineEls = [];
  let currentLine = -1;
  let hoverToken = 0;
  let plainTravel = 0;    // how far plain lyrics scroll over the song, measured on render/resize
  let looping = false;    // the follow-playback loop only runs while it has work
  let visible = true;

  // re-measure when the terminal changes size
  new ResizeObserver(() => {
    if (lyrics.kind === 'plain' && linesEl) measurePlain();
    currentLine = -1; // re-anchor synced lyrics on the next frame
  }).observe(body);
  // pause the loop while the terminal is off screen (other screens, hidden window)
  new IntersectionObserver(([entry]) => {
    visible = entry.isIntersecting;
    if (visible) startLoop();
  }).observe(body);

  function measurePlain() {
    plainTravel = Math.max(0, linesEl.scrollHeight - body.clientHeight * 0.6);
  }

  function header(title, meta = '') {
    titleEl.textContent = title;
    metaEl.textContent = meta;
  }

  function message(text, blink = false) {
    const div = document.createElement('div');
    div.className = 'term-msg' + (blink ? ' blink' : '');
    div.textContent = text;
    body.replaceChildren(div);
    linesEl = null;
    lineEls = [];
  }

  // ---- lyrics ----
  function renderLyrics() {
    if (mode !== 'lyrics') return;
    const name = track ? track.name.toUpperCase() : '';
    switch (lyrics.kind) {
      case 'loading': header('> LYRICS', name); return message('DECRYPTING LYRICS', true);
      case 'instrumental': header('> LYRICS', name); return message('// INSTRUMENTAL');
      case 'none': header('> LYRICS', name);
        return message(!track ? 'NO SIGNAL' : lyrics.offline ? 'LYRICS SERVER UNREACHABLE' : 'NO LYRICS FOUND', true);
    }
    header('> LYRICS', `${lyrics.kind === 'synced' ? 'SYNCED' : 'PLAIN'} // ${name}`);
    linesEl = document.createElement('div');
    linesEl.className = `term-lines ${lyrics.kind}`;
    lineEls = lyrics.lines.map(l => {
      const div = document.createElement('div');
      div.className = 'term-line';
      div.textContent = l.text;
      linesEl.append(div);
      return div;
    });
    body.replaceChildren(linesEl);
    currentLine = -1;
    if (lyrics.kind === 'plain') measurePlain();
    startLoop();
  }

  async function loadLyrics(t) {
    try {
      const res = await window.spotify.getLyrics({
        track: t.name,
        artist: t.artists?.[0]?.name ?? '',
        album: t.album?.name ?? '',
        duration: (t.duration_ms ?? 0) / 1000,
      });
      if (res?.error) return { kind: 'error' };
      if (res?.synced) {
        const lines = parseLrc(res.synced);
        if (lines.length) return { kind: 'synced', lines };
      }
      if (res?.plain) {
        return { kind: 'plain', lines: res.plain.split('\n').map(text => ({ text: text.trim() || ' ' })) };
      }
      if (res?.instrumental) return { kind: 'instrumental' };
    } catch (e) {
      console.warn('Lyrics unavailable:', e.message);
      return { kind: 'error' };
    }
    return { kind: 'none' };
  }

  async function setTrack(t) {
    track = t;
    if (!t) { lyrics = { kind: 'none' }; renderLyrics(); return; }
    if (lyricsCache.has(t.id)) {
      lyrics = lyricsCache.get(t.id);
      renderLyrics();
      return;
    }
    lyrics = { kind: 'loading' };
    renderLyrics();
    let result = await loadLyrics(t);
    // LRCLIB unreachable or slow: try again a couple of times, and don't
    // remember the failure, so coming back to the song tries afresh
    for (let attempt = 1; result.kind === 'error' && attempt <= 2 && track === t; attempt++) {
      await new Promise(r => setTimeout(r, 3000 * attempt));
      if (track === t) result = await loadLyrics(t);
    }
    if (result.kind !== 'error') lyricsCache.set(t.id, result);
    else result = { kind: 'none', offline: true };
    if (track !== t) return; // skipped to another song while loading
    lyrics = result;
    renderLyrics();
  }

  // follow playback: light the current line and keep it in view
  function startLoop() {
    if (looping) return;
    looping = true;
    requestAnimationFrame(tick);
  }

  function tick() {
    if (!visible || mode !== 'lyrics' || !linesEl || !lineEls.length) { looping = false; return; }
    requestAnimationFrame(tick);
    const pos = getPosition();

    if (lyrics.kind === 'synced') {
      let i = -1;
      if (pos != null) {
        const t = pos + LYRIC_LEAD_MS;
        while (i + 1 < lyrics.lines.length && lyrics.lines[i + 1].t <= t) i++;
      }
      if (i === currentLine) return;
      lineEls[currentLine]?.classList.remove('now');
      lineEls[i]?.classList.add('now');
      lineEls.forEach((el, k) => el.classList.toggle('past', k < i));
      currentLine = i;
      const anchor = lineEls[Math.max(0, i)];
      const offset = anchor.offsetTop + anchor.offsetHeight / 2 - body.clientHeight * CURRENT_LINE_AT;
      linesEl.style.transform = `translateY(${-Math.max(0, offset)}px)`;
    } else if (lyrics.kind === 'plain') {
      // no timestamps: scroll through at the song's pace
      const duration = track?.duration_ms || 1;
      const frac = pos == null ? 0 : Math.min(1, pos / duration);
      linesEl.style.transform = `translateY(${-frac * plainTravel}px)`;
    }
  }

  function showLyrics() {
    hoverToken++;
    if (mode === 'lyrics') return;
    mode = 'lyrics';
    renderLyrics();
  }

  // ---- playlist data stream ----
  function renderStream(pl, songs) {
    header(`> ${pl.name.toUpperCase()}`, `${pl.tracks?.total ?? pl.items?.total ?? songs.length} SONGS`);
    if (!songs.length) return message('// EMPTY PLAYLIST');
    const stream = document.createElement('div');
    stream.className = 'term-stream';
    // doubled so the scroll loops seamlessly
    for (let pass = 0; pass < 2; pass++) {
      songs.forEach((s, i) => {
        const row = document.createElement('div');
        const num = document.createElement('b');
        num.textContent = pad2(i + 1);
        row.append(num, s);
        stream.append(row);
      });
    }
    stream.style.animationDuration = `${Math.max(6, songs.length * 0.9)}s`;
    body.replaceChildren(stream);
    linesEl = null;
    lineEls = [];
  }

  async function showPlaylist(pl) {
    mode = 'playlist';
    const token = ++hoverToken;
    if (songsCache.has(pl.id)) return renderStream(pl, songsCache.get(pl.id));

    header(`> ${pl.name.toUpperCase()}`, '');
    message('READING', true);
    await new Promise(r => setTimeout(r, HOVER_DELAY_MS));
    if (token !== hoverToken) return;

    try {
      const res = await window.spotify.getPlaylistTracks({ playlistId: pl.id, offset: 0, limit: STREAM_SONGS });
      const songs = (res?.items || [])
        .map(it => it.track ?? it.item)
        .filter(Boolean)
        .map(t => `${t.name} — ${(t.artists || []).map(a => a.name).join(', ')}`.toUpperCase());
      songsCache.set(pl.id, songs);
      if (token === hoverToken) renderStream(pl, songs);
    } catch (e) {
      if (token === hoverToken) message('// READ ERROR');
    }
  }

  // forget one playlist's songs, or every playlist's when no id is given
  function forgetPlaylist(id) { id == null ? songsCache.clear() : songsCache.delete(id); }

  renderLyrics();
  return { setTrack, showLyrics, showPlaylist, forgetPlaylist };
}
