const { app, BrowserWindow, ipcMain, shell, desktopCapturer } = require('electron');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const https = require('https');
const { URL: NodeURL } = require('url');
const fs = require('fs');

const CONFIG_PATH = path.join(app.getPath('userData'), 'config.json');
const REDIRECT_PORT = 8888;
const REDIRECT_URI = `http://127.0.0.1:${REDIRECT_PORT}/callback`;
const SCOPES = [
  'user-library-read',
  'playlist-read-private',
  'playlist-modify-public',
  'playlist-modify-private',
  'user-read-private',
  'user-read-playback-state',
  'user-modify-playback-state',
].join(' ');

let mainWindow;
let authServer;

function loadConfig() {
  try { return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')); }
  catch { return {}; }
}

function saveConfig(data) {
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(data, null, 2));
}

function generateCodeVerifier() {
  return crypto.randomBytes(64).toString('base64url');
}

function generateCodeChallenge(verifier) {
  return crypto.createHash('sha256').update(verifier).digest('base64url');
}

function spotifyRequest(options, postData) {
  return new Promise((resolve, reject) => {
    const req = https.request(options, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: data ? JSON.parse(data) : {} }); }
        catch { resolve({ status: res.statusCode, body: data }); }
      });
    });
    req.on('error', reject);
    if (postData) req.write(postData);
    req.end();
  });
}

async function refreshAccessToken(clientId, refreshToken) {
  const params = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: clientId,
  });
  const res = await spotifyRequest({
    hostname: 'accounts.spotify.com',
    path: '/api/token',
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  }, params.toString());
  if (res.status === 200) return res.body;
  throw new Error('Failed to refresh token');
}

async function apiCall(method, endpoint, body, clientId) {
  const config = loadConfig();

  async function doRequest(token) {
    return spotifyRequest({
      hostname: 'api.spotify.com',
      path: endpoint,
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    }, body ? JSON.stringify(body) : undefined);
  }

  let res = await doRequest(config.accessToken);
  if (res.status === 401) {
    const refreshed = await refreshAccessToken(clientId, config.refreshToken);
    config.accessToken = refreshed.access_token;
    if (refreshed.refresh_token) config.refreshToken = refreshed.refresh_token;
    saveConfig(config);
    res = await doRequest(config.accessToken);
  }
  return res;
}

function startAuth(clientId) {
  return new Promise((resolve, reject) => {
    const verifier = generateCodeVerifier();
    const challenge = generateCodeChallenge(verifier);
    const state = crypto.randomBytes(16).toString('hex');

    const authUrl = new URL('https://accounts.spotify.com/authorize');
    authUrl.searchParams.set('client_id', clientId);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('redirect_uri', REDIRECT_URI);
    authUrl.searchParams.set('state', state);
    authUrl.searchParams.set('scope', SCOPES);
    authUrl.searchParams.set('code_challenge_method', 'S256');
    authUrl.searchParams.set('code_challenge', challenge);

    if (authServer) authServer.close();

    authServer = http.createServer(async (req, res) => {
      const parsed = new NodeURL(req.url, `http://127.0.0.1:${REDIRECT_PORT}`);
      if (parsed.pathname !== '/callback') { res.end(); return; }

      const code = parsed.searchParams.get('code');
      if (!code || parsed.searchParams.get('state') !== state) {
        res.writeHead(400);
        res.end('<h2>Auth failed — you can close this tab.</h2>');
        authServer.close();
        reject(new Error('Auth failed'));
        return;
      }

      res.end('<h2 style="font-family:sans-serif;padding:40px">Login successful! Switch back to Song Sorter.</h2>');
      authServer.close();

      const params = new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: REDIRECT_URI,
        client_id: clientId,
        code_verifier: verifier,
      });

      const tokenRes = await spotifyRequest({
        hostname: 'accounts.spotify.com',
        path: '/api/token',
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      }, params.toString());

      if (tokenRes.status === 200) {
        const cfg = loadConfig();
        cfg.clientId = clientId;
        cfg.accessToken = tokenRes.body.access_token;
        cfg.refreshToken = tokenRes.body.refresh_token;
        saveConfig(cfg);
        resolve(tokenRes.body);
      } else {
        reject(new Error('Token exchange failed: ' + JSON.stringify(tokenRes.body)));
      }
    });

    authServer.listen(REDIRECT_PORT, '127.0.0.1', () => shell.openExternal(authUrl.toString()));
  });
}

// --- IPC ---
ipcMain.handle('get-config', () => loadConfig());

ipcMain.handle('save-client-id', (_, clientId) => {
  const cfg = loadConfig();
  cfg.clientId = clientId;
  saveConfig(cfg);
  return true;
});

ipcMain.handle('authenticate', async (_, clientId) => {
  await startAuth(clientId);
  return true;
});


ipcMain.handle('get-liked-songs', async (_, { offset, limit }) => {
  const cfg = loadConfig();
  const res = await apiCall('GET', `/v1/me/tracks?offset=${offset}&limit=${limit}`, null, cfg.clientId);
  return res.body;
});

// All of the user's playlists, following Spotify's pages (50 per request).
// Called on start and by the Sync button, so deleted ones drop out.
ipcMain.handle('get-playlists', async () => {
  const cfg = loadConfig();
  const items = [];
  for (let offset = 0; offset < 1000; offset += 50) {
    const res = await apiCall('GET', `/v1/me/playlists?limit=50&offset=${offset}`, null, cfg.clientId);
    const page = res.body?.items || [];
    items.push(...page);
    if (!res.body?.next || page.length === 0) break;
  }
  return { items, total: items.length };
});

ipcMain.handle('create-playlist', async (_, { name }) => {
  const cfg = loadConfig();
  const res = await apiCall('POST', '/v1/me/playlists', { name, public: false }, cfg.clientId);
  return res.body;
});

ipcMain.handle('set-playlist-cover', async (_, { playlistId, imageBase64 }) => {
  const cfg = loadConfig();
  const jpegData = imageBase64.replace(/^data:image\/\w+;base64,/, '');
  return new Promise((resolve, reject) => {
    const body = jpegData;
    const req = https.request({
      hostname: 'api.spotify.com',
      path: `/v1/playlists/${playlistId}/images`,
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${cfg.accessToken}`,
        'Content-Type': 'image/jpeg',
        'Content-Length': Buffer.byteLength(body, 'base64'),
      },
    }, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on('error', reject);
    req.write(body, 'base64');
    req.end();
  });
});

ipcMain.handle('add-to-playlist', async (_, { playlistId, trackUri }) => {
  const cfg = loadConfig();
  const res = await apiCall('POST', `/v1/playlists/${playlistId}/items`, { uris: [trackUri] }, cfg.clientId);
  return res.body;
});

ipcMain.handle('open-spotify', () => shell.openExternal('spotify:'));

ipcMain.handle('save-progress', (_, { key, index }) => {
  const cfg = loadConfig();
  if (!cfg.progress) cfg.progress = {};
  cfg.progress[key] = index;
  saveConfig(cfg);
  return true;
});

// Songs in a playlist. Spotify deprecated /tracks for /items, which names
// each entry's song `item` instead of `track`; normalise so the rest of the
// app can keep reading `.track`.
ipcMain.handle('get-playlist-tracks', async (_, { playlistId, offset, limit }) => {
  const cfg = loadConfig();
  const res = await apiCall('GET', `/v1/playlists/${playlistId}/items?offset=${offset}&limit=${limit}`, null, cfg.clientId);
  if (res.status >= 400) console.warn('Playlist items failed:', res.status, res.body?.error?.message);
  const body = res.body || {};
  body.items = (body.items || []).map(entry => ({ ...entry, track: entry.track ?? entry.item }));
  return body;
});


ipcMain.handle('pause-playback', async () => {
  const cfg = loadConfig();
  const res = await apiCall('PUT', '/v1/me/player/pause', null, cfg.clientId);
  return res.status;
});

// resume: continue whatever Spotify paused, exactly where it stopped (no track
//   in the request, which is what makes Spotify resume instead of restart).
// Otherwise starts trackUri, at positionMs if given.
ipcMain.handle('play', async (_, { deviceId, trackUri, positionMs = 0, resume = false }) => {
  const cfg = loadConfig();
  const endpoint = deviceId ? `/v1/me/player/play?device_id=${deviceId}` : '/v1/me/player/play';
  let body = null;
  if (!resume) {
    body = { uris: [trackUri] };
    if (positionMs > 0) body.position_ms = Math.round(positionMs);
  }
  const res = await apiCall('PUT', endpoint, body, cfg.clientId);
  return res.status;
});

// What Spotify is actually playing and how far in, so the app's progress bar
// and lyrics can correct themselves (drift, or pausing/seeking in Spotify).
ipcMain.handle('get-playback', async () => {
  const cfg = loadConfig();
  const res = await apiCall('GET', '/v1/me/player', null, cfg.clientId);
  if (res.status !== 200 || !res.body) return null; // 204: nothing playing
  return {
    isPlaying: !!res.body.is_playing,
    progressMs: res.body.progress_ms ?? 0,
    trackId: res.body.item?.id ?? null,
  };
});

ipcMain.handle('get-devices', async () => {
  const cfg = loadConfig();
  const res = await apiCall('GET', '/v1/me/player/devices', null, cfg.clientId);
  return res.body;
});

ipcMain.handle('get-desktop-sources', async () => {
  const sources = await desktopCapturer.getSources({ types: ['screen'] });
  return sources.map(s => ({ id: s.id, name: s.name }));
});


// ---- Lyrics (LRCLIB: free, no key; https://lrclib.net/docs) ----
// Only the song's title, artist, album and length are sent.
const LRCLIB = 'https://lrclib.net/api';
const LRCLIB_HEADERS = { 'User-Agent': 'SongSorter (desktop app)' };
const lyricsResult = r => ({
  synced: r.syncedLyrics || null,
  plain: r.plainLyrics || null,
  instrumental: !!r.instrumental,
});

// Returns lyrics, null when LRCLIB has none, or { error: true } when it
// couldn't be reached (so the window retries instead of showing "none").
const LYRICS_TIMEOUT_MS = 10000;
async function lrclib(path, params) {
  const res = await fetch(`${LRCLIB}/${path}?${new URLSearchParams(params)}`, {
    headers: LRCLIB_HEADERS, signal: AbortSignal.timeout(LYRICS_TIMEOUT_MS),
  });
  if (res.status === 404) return null;          // genuinely not there
  if (!res.ok) throw new Error(`LRCLIB ${res.status}`);
  return res.json();
}

ipcMain.handle('get-lyrics', async (_, { track, artist, album, duration }) => {
  // exact match on all four fields first…
  let exactMatch = null, exactFailed = false;
  try {
    exactMatch = await lrclib('get', {
      track_name: track, artist_name: artist, album_name: album, duration: String(Math.round(duration)),
    });
  } catch (e) {
    exactFailed = true;
    console.warn('Lyrics lookup failed:', e.message);
  }
  if (exactMatch?.syncedLyrics || exactMatch?.instrumental) return lyricsResult(exactMatch);

  // …then a looser search (album or length often differ between releases).
  // Also used when the exact match only has plain lyrics: another release
  // of the same song often has synced ones. If this fails, fall back to
  // whatever the exact match found.
  let results;
  try {
    results = await lrclib('search', { track_name: track, artist_name: artist }) ?? [];
  } catch (e) {
    console.warn('Lyrics search failed:', e.message);
    if (exactMatch) return lyricsResult(exactMatch);
    return { error: true };
  }
  // prefer synced lyrics whose length is close to this song's
  const synced = results
    .filter(r => r.syncedLyrics)
    .sort((a, b) => Math.abs(a.duration - duration) - Math.abs(b.duration - duration))[0];
  if (synced && Math.abs(synced.duration - duration) < 15) return lyricsResult(synced);
  if (exactMatch) return lyricsResult(exactMatch);
  const best = synced || results.find(r => r.plainLyrics || r.instrumental);
  if (best) return lyricsResult(best);
  // the search worked but found nothing; only "none" if the exact lookup also worked
  return exactFailed ? { error: true } : null;
});

ipcMain.handle('get-me', async () => {
  const cfg = loadConfig();
  const res = await apiCall('GET', '/v1/me', null, cfg.clientId);
  return res.body;
});

// Allow audio autoplay without requiring a prior user gesture
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

// --- Bootstrap ---
app.whenReady().then(() => {
  mainWindow = new BrowserWindow({
    width: 1140,      // size when leaving full screen
    height: 620,
    minWidth: 1000,
    minHeight: 600,
    fullscreen: true,
    titleBarStyle: 'hiddenInset',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
    },
  });
  mainWindow.loadFile(path.join(__dirname, 'index.html'));
});

app.on('window-all-closed', () => app.quit());
