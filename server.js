'use strict';
require('dotenv').config();

const express  = require('express');
const http     = require('http');
const https    = require('https');
const { Server } = require('socket.io');
const path     = require('path');
const fs       = require('fs');
const { exec } = require('child_process');
const tmi      = require('tmi.js');
const { handleChatMessage } = require('./server-plugin');
const YouTubeSR = require('youtube-sr').default;

// ─── YouTube Data API v3 playlist fetcher ──────────────────────────────────
// Uses the official API instead of scraping — reliable, no cookie games.
// Requires YOUTUBE_API_KEY in .env (free key from console.cloud.google.com).

function httpsGet(url) {
    return new Promise((resolve, reject) => {
        https.get(url, res => {
            let body = '';
            res.on('data', d => body += d);
            res.on('end', () => {
                try { resolve(JSON.parse(body)); }
                catch (e) { reject(new Error('YouTube API returned non-JSON response')); }
            });
        }).on('error', reject);
    });
}

/**
 * Fetch all videos in a YouTube playlist via the Data API v3.
 * Returns an array of { id, title, url, duration (ms) } objects.
 * Throws a descriptive Error if the key is missing, invalid, or the playlist can't be found.
 */
async function fetchPlaylistViaAPI(playlistId) {
    const url = `https://www.youtube.com/playlist?list=${playlistId}`;
    let playlist;
    try {
        playlist = await YouTubeSR.getPlaylist(url, { fetchAll: true });
    } catch (e) {
        // Retry once without fetchAll if full fetch fails
        try { playlist = await YouTubeSR.getPlaylist(url); } catch (_) {}
    }
    if (!playlist || !Array.isArray(playlist.videos) || !playlist.videos.length)
        throw new Error('Playlist not found or contains no videos. Make sure it is public and the URL is correct.');
    return playlist.videos.filter(v => v?.id).map(v => ({
        id:       v.id,
        title:    v.title || 'Unknown',
        url:      `https://www.youtube.com/watch?v=${v.id}`,
        duration: v.duration ? v.duration * 1000 : 0
    }));
}

/** Convert ISO 8601 duration (PT4M13S) to milliseconds */
function iso8601ToMs(str) {
    if (!str) return 0;
    const m = str.match(/PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/);
    if (!m) return 0;
    const h = parseInt(m[1] || '0', 10);
    const min = parseInt(m[2] || '0', 10);
    const s   = parseInt(m[3] || '0', 10);
    return (h * 3600 + min * 60 + s) * 1000;
}

/**
 * Resolve any YouTube URL or search query to a video object via the Data API.
 * Accepts: youtube.com/watch?v=..., youtu.be/..., or a plain search string.
 */
async function resolveVideoViaAPI(query) {
    // Extract video ID from URL if present
    let videoId = null;
    const watchMatch = query.match(/[?&]v=([^&]+)/);
    const shortMatch = query.match(/youtu\.be\/([^?&]+)/);
    if (watchMatch) videoId = watchMatch[1];
    else if (shortMatch) videoId = shortMatch[1];

    if (videoId) {
        const video = await YouTubeSR.getVideo(`https://www.youtube.com/watch?v=${videoId}`);
        if (!video) return null;
        return { id: video.id, title: video.title, url: `https://www.youtube.com/watch?v=${video.id}`, duration: video.duration ? video.duration * 1000 : 0 };
    }

    const video = await YouTubeSR.searchOne(query, 'video');
    if (!video) return null;
    return { id: video.id, title: video.title, url: `https://www.youtube.com/watch?v=${video.id}`, duration: video.duration ? video.duration * 1000 : 0 };
}

/** Extract playlist ID from any YouTube playlist URL */
function extractPlaylistId(url) {
    const m = url.match(/[?&]list=([^&]+)/);
    return m ? m[1] : null;
}

// youtube-sr is no longer used — all lookups go through YouTube Data API v3.

const app    = express();
const server = http.createServer(app);
const io     = new Server(server);
const PORT   = parseInt(process.env.PORT || '47822', 10);

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// ─── .env helpers ─────────────────────────────────────────────────────────────
const ENV_PATH = path.join(__dirname, '.env');

function readEnvFile() {
    if (!fs.existsSync(ENV_PATH)) return {};
    return Object.fromEntries(
        fs.readFileSync(ENV_PATH, 'utf8')
            .split('\n')
            .filter(l => l.includes('=') && !l.trimStart().startsWith('#'))
            .map(l => { const i = l.indexOf('='); return [l.slice(0, i).trim(), l.slice(i + 1).trim()]; })
    );
}

function writeEnvKey(key, value) {
    let content = fs.existsSync(ENV_PATH) ? fs.readFileSync(ENV_PATH, 'utf8') : '';
    // Match both active and commented-out versions of the key
    const re = new RegExp(`^#?\\s*${key}=.*$`, 'm');
    if (re.test(content)) {
        content = content.replace(re, `${key}=${value}`);
    } else {
        content = content.trimEnd() + `\n${key}=${value}\n`;
    }
    fs.writeFileSync(ENV_PATH, content, 'utf8');
}

// ─── Database ─────────────────────────────────────────────────────────────────
const DB_PATH = path.join(__dirname, 'sr_db.json');
let db = {
    song_queue:            [],
    song_history:          [],
    music_volume:          100,
    fallback_playlist_url: '',
    fallback_tracks:       [],
    fallback_mode:         'off',
    max_song_duration:     0    // minutes; 0 = no limit
};

if (fs.existsSync(DB_PATH)) {
    try {
        const saved = JSON.parse(fs.readFileSync(DB_PATH, 'utf8'));
        db = { ...db, ...saved };
        if (!Array.isArray(db.song_queue))      db.song_queue      = [];
        if (!Array.isArray(db.song_history))    db.song_history    = [];
        if (!Array.isArray(db.fallback_tracks)) db.fallback_tracks = [];
        if (typeof db.music_volume !== 'number' || Number.isNaN(db.music_volume)) db.music_volume = 100;
        if (typeof db.max_song_duration !== 'number' || Number.isNaN(db.max_song_duration)) db.max_song_duration = 0;
    } catch (e) { console.error('DB load error:', e.message); }
}

function saveDB() {
    fs.writeFileSync(DB_PATH, JSON.stringify(db, null, 2));
}

function archiveSong(song) {
    if (!song) return;
    db.song_history.unshift({ ...song, played: true, played_at: new Date().toISOString() });
    if (db.song_history.length > 500) db.song_history.length = 500;
}

// ─── Twitch state ─────────────────────────────────────────────────────────────
let twitchClient   = null;
let twitchUsername = null;
let twitchChannel  = null;
let twitchStatus   = 'disconnected'; // 'disconnected' | 'connecting' | 'connected' | 'error'

function canControlOverlayMusic(tags) {
    return tags?.mod || tags?.badges?.broadcaster === '1';
}

// ─── Connect tmi.js ───────────────────────────────────────────────────────────
async function connectTwitch(oauthToken) {
    twitchStatus = 'connecting';
    io.emit('twitch_status', getTwitchStatusPayload());

    // Strip oauth: prefix for the validation call — Twitch wants just the bare token.
    // tmi.js wants the oauth: prefix; we re-add it below when building the client.
    const bareToken = oauthToken.startsWith('oauth:') ? oauthToken.slice(6) : oauthToken;

    // Validate token → get username from Twitch
    let validateData;
    try {
        validateData = await new Promise((resolve, reject) => {
            const req = https.request(
                {
                    hostname: 'id.twitch.tv',
                    path:     '/oauth2/validate',
                    headers:  { Authorization: `OAuth ${bareToken}` }
                },
                res => {
                    let body = '';
                    res.on('data', d => body += d);
                    res.on('end', () => {
                        try { resolve({ status: res.statusCode, body: JSON.parse(body) }); }
                        catch (e) { reject(new Error('Twitch validation returned non-JSON response')); }
                    });
                }
            );
            req.on('error', reject);
            req.end();
        });
    } catch (e) {
        console.error('  ❌ Twitch token validation failed:', e.message);
        twitchStatus = 'error';
        io.emit('twitch_status', getTwitchStatusPayload());
        return;
    }

    if (validateData.status !== 200) {
        console.warn('  ⚠️  Twitch token invalid/expired — clearing saved token...');
        writeEnvKey('TWITCH_OAUTH', '');
        process.env.TWITCH_OAUTH = '';
        twitchStatus = 'disconnected';
        io.emit('twitch_status', getTwitchStatusPayload());
        // Don't auto-open browser — the dashboard Connect button handles re-auth.
        return;
    }

    twitchUsername = validateData.body.login;

    // Read TWITCH_CHANNEL fresh from .env (not stale process.env from startup)
    // so manual edits are always picked up without a restart.
    const freshEnv = readEnvFile();
    const configuredChannel = (freshEnv.TWITCH_CHANNEL || '').trim();
    twitchChannel = configuredChannel || twitchUsername;

    // Always write back so .env stays in sync and the field is never blank.
    writeEnvKey('TWITCH_CHANNEL', twitchChannel);
    process.env.TWITCH_CHANNEL = twitchChannel;
    console.log(`  ✅ TWITCH_CHANNEL set to #${twitchChannel}`);

    // Disconnect old client if any
    if (twitchClient) {
        try { await twitchClient.disconnect(); } catch (_) {}
        twitchClient = null;
    }

    twitchClient = new tmi.Client({
        options:  { debug: false },
        identity: {
            username: twitchUsername,
            password: `oauth:${bareToken}`
        },
        channels: [twitchChannel]
    });

    twitchClient.on('message', async (channel, tags, message, self) => {
        if (self) return;
        const text = message.trim();
        if (!text.startsWith('!')) return;
        const parts   = text.slice(1).split(/\s+/);
        const trigger = parts[0].toLowerCase();
        const args    = parts.slice(1);
        const uname   = tags['display-name'] || tags.username;
        await handleChatMessage(
            { channel, tags, trigger, args, username: uname },
            { io, db, saveDB, config: {}, canControlOverlayMusic, getTwitchClient: () => twitchClient }
        );
    });

    twitchClient.on('disconnected', reason => {
        console.warn('  ⚠️  Twitch disconnected:', reason);
        twitchStatus = 'disconnected';
        io.emit('twitch_status', getTwitchStatusPayload());
    });

    try {
        await twitchClient.connect();
        twitchStatus = 'connected';
        console.log(`  💬 Twitch chat connected → #${twitchChannel} (as ${twitchUsername})`);
        io.emit('twitch_status', getTwitchStatusPayload());
    } catch (err) {
        console.error('  ❌ Twitch connect failed:', err.message);
        twitchStatus = 'error';
        io.emit('twitch_status', getTwitchStatusPayload());
    }
}

function getTwitchStatusPayload() {
    return {
        status:   twitchStatus,
        username: twitchUsername,
        channel:  twitchChannel
    };
}

// ─── OAuth: open browser ──────────────────────────────────────────────────────
function openTwitchLoginBrowser() {
    const clientId = process.env.TWITCH_CLIENT_ID;
    if (!clientId) {
        console.warn('  ⚠️  TWITCH_CLIENT_ID not set — cannot open Twitch login.');
        console.warn('     Add it to your .env file. See .env.example for details.\n');
        return;
    }

    const redirectUri = encodeURIComponent(`http://localhost:${PORT}/auth/twitch/callback`);
    const scopes      = encodeURIComponent('chat:read chat:edit');
    const authUrl     = `https://id.twitch.tv/oauth2/authorize?client_id=${clientId}&redirect_uri=${redirectUri}&response_type=token&scope=${scopes}&force_verify=true`;

    console.log('\n  🔑 Opening Twitch login in your browser...');
    console.log(`     Or visit manually:\n     ${authUrl}\n`);

    const cmd = process.platform === 'win32'  ? `start "" "${authUrl}"` :
                process.platform === 'darwin' ? `open "${authUrl}"` :
                                                `xdg-open "${authUrl}"`;
    exec(cmd);
}

// ─── OAuth routes ─────────────────────────────────────────────────────────────

// Step 1 — dashboard link opens this, which redirects straight to Twitch
app.get('/auth/twitch/login', (_req, res) => {
    const clientId = process.env.TWITCH_CLIENT_ID;
    if (!clientId) {
        return res.status(500).send('TWITCH_CLIENT_ID not set in .env');
    }
    const redirectUri = encodeURIComponent(`http://localhost:${PORT}/auth/twitch/callback`);
    const scopes      = encodeURIComponent('chat:read chat:edit');
    const url         = `https://id.twitch.tv/oauth2/authorize?client_id=${clientId}&redirect_uri=${redirectUri}&response_type=token&scope=${scopes}&force_verify=true`;
    res.redirect(url);
});

// Step 2 — Twitch redirects here; page grabs token from URL fragment & POSTs it
app.get('/auth/twitch/callback', (_req, res) => {
    res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8"/>
  <title>DJLeadBot — Twitch Login</title>
  <style>
    *{box-sizing:border-box;margin:0;padding:0}
    body{font-family:sans-serif;display:flex;align-items:center;justify-content:center;
         height:100vh;background:#0e0e10;color:#efeff1}
    .box{text-align:center;max-width:400px;padding:32px}
    h2{color:#9147ff;margin-bottom:12px;font-size:22px}
    p{color:#adadb8;font-size:15px;line-height:1.6}
    .spinner{width:36px;height:36px;border:3px solid #333;border-top-color:#9147ff;
             border-radius:50%;animation:spin 0.7s linear infinite;margin:20px auto}
    @keyframes spin{to{transform:rotate(360deg)}}
  </style>
</head>
<body>
<div class="box">
  <h2 id="title">Connecting to Twitch...</h2>
  <div class="spinner" id="spinner"></div>
  <p id="msg">Just a moment...</p>
</div>
<script>
  const hash   = window.location.hash.slice(1);
  const params = Object.fromEntries(new URLSearchParams(hash));

  if (params.access_token) {
    fetch('/auth/twitch/token', {
      method:  'POST',
      headers: {'Content-Type':'application/json'},
      body:    JSON.stringify({ token: params.access_token })
    })
    .then(r => r.json())
    .then(d => {
      if (d.ok) {
        // Redirect back to dashboard — connected!
        window.location.href = '/dashboard';
      } else {
        document.getElementById('spinner').style.display = 'none';
        document.getElementById('title').textContent = '❌ Something went wrong';
        document.getElementById('msg').textContent   = 'Check the DJLeadBot console for details.';
      }
    })
    .catch(() => {
      document.getElementById('spinner').style.display = 'none';
      document.getElementById('title').textContent = '❌ Error';
      document.getElementById('msg').textContent   = 'Could not reach DJLeadBot. Is it still running?';
    });
  } else {
    document.getElementById('spinner').style.display = 'none';
    document.getElementById('title').textContent = '❌ No token received';
    document.getElementById('msg').textContent   = 'Twitch did not return a token. Close this tab and try again.';
  }
</script>
</body>
</html>`);
});

// Step 3 — callback page POSTs the token here; we save + connect
let connectingInProgress = false;
app.post('/auth/twitch/token', async (req, res) => {
    const token = req.body?.token;
    if (!token) return res.json({ ok: false, error: 'No token provided' });
    if (connectingInProgress) return res.json({ ok: true }); // prevent duplicate connects

    connectingInProgress = true;
    // Save the bare token (no oauth: prefix) — connectTwitch normalises it.
    const bareToken = token.startsWith('oauth:') ? token.slice(6) : token;
    writeEnvKey('TWITCH_OAUTH', bareToken);
    process.env.TWITCH_OAUTH = bareToken;

    res.json({ ok: true });
    try {
        await connectTwitch(bareToken);
    } finally {
        connectingInProgress = false;
    }
});

// Disconnect endpoint — cleanly tears down tmi.js and clears the saved token
app.post('/auth/twitch/disconnect', async (_req, res) => {
    if (twitchClient) {
        try { await twitchClient.disconnect(); } catch (_) {}
        twitchClient = null;
    }
    twitchUsername = null;
    twitchChannel  = null;
    twitchStatus   = 'disconnected';
    writeEnvKey('TWITCH_OAUTH', '');
    process.env.TWITCH_OAUTH = '';
    io.emit('twitch_status', getTwitchStatusPayload());
    console.log('  🔌 Twitch disconnected by user.');
    res.json({ ok: true });
});

// Status endpoint for the dashboard
app.get('/api/twitch/status', (_req, res) => res.json(getTwitchStatusPayload()));

// ─── Clean URLs ───────────────────────────────────────────────────────────────
app.get('/',          (_req, res) => res.redirect('/dashboard'));
app.get('/dashboard', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'dashboard.html')));
app.get('/overlay',   (_req, res) => res.sendFile(path.join(__dirname, 'public', 'overlay.html')));
app.get('/queue',     (_req, res) => res.sendFile(path.join(__dirname, 'public', 'queue.html')));

// ─── Socket ───────────────────────────────────────────────────────────────────
io.on('connection', (socket) => {
    socket.emit('queue_update',    db.song_queue.filter(s => !s.played));
    socket.emit('playlist_update', db.song_history.slice(0, 100));
    socket.emit('music_volume',    { volume: Math.max(0, Math.min(100, db.music_volume)) });
    socket.emit('fallback_playlist', { tracks: db.fallback_tracks || [], mode: db.fallback_mode || 'off' });
    socket.emit('twitch_status',   getTwitchStatusPayload());
    socket.emit('settings',        { max_song_duration: db.max_song_duration ?? 0 });

    socket.on('song_started', (data) => {
        const id = parseInt(data?.id, 10);
        if (Number.isNaN(id)) return;
        const song   = db.song_queue.find(e => e.id === id);
        const before = db.song_queue.length;
        db.song_queue = db.song_queue.filter(e => e.id !== id);
        if (db.song_queue.length !== before) {
            archiveSong(song);
            saveDB();
            io.emit('queue_update',    db.song_queue.filter(s => !s.played));
            io.emit('playlist_update', db.song_history.slice(0, 100));
        }
    });

    socket.on('disconnect', () => {});
});

// ─── API: Queue ───────────────────────────────────────────────────────────────

/** Returns an error string if the video exceeds the max duration, or null if OK */
function checkDurationLimit(videoDurationMs) {
    const limitMin = db.max_song_duration ?? 0;
    if (!limitMin || !videoDurationMs) return null;
    const limitMs = limitMin * 60 * 1000;
    if (videoDurationMs > limitMs) {
        const m = Math.floor(videoDurationMs / 60000);
        const s = Math.floor((videoDurationMs % 60000) / 1000);
        return `Song is too long (${m}:${String(s).padStart(2,'0')} — limit is ${limitMin} min)`;
    }
    return null;
}

app.get('/api/queue', (_req, res) => res.json(db.song_queue.filter(s => !s.played)));

app.post('/api/queue/priority', async (req, res) => {
    const { id, query, requested_by } = req.body;
    if (id != null) {
        const idx = db.song_queue.findIndex(s => !s.played && s.id === parseInt(id, 10));
        if (idx === -1) return res.status(404).json({ error: 'Song not found in queue' });
        const [song] = db.song_queue.splice(idx, 1);
        db.song_queue.unshift(song);
        saveDB();
        io.emit('queue_update', db.song_queue.filter(s => !s.played));
        return res.json({ success: true, entry: song });
    }
    if (!query) return res.status(400).json({ error: 'id or query is required' });

    // ── Playlist URL: pull in every track via YouTube Data API v3 ───────────
    if (/[?&]list=/.test(query)) {
        const playlistId = extractPlaylistId(query);
        if (!playlistId) return res.status(400).json({ error: 'Could not extract playlist ID from URL.' });
        try {
            console.log(`[playlist] Loading playlist ${playlistId} via YouTube Data API v3...`);
            const videos = await fetchPlaylistViaAPI(playlistId);
            if (!videos.length) {
                return res.status(404).json({ error: 'Playlist loaded but contains no videos. Make sure it is public.' });
            }
            const added = [];
            let skippedDupe = 0, skippedLong = 0;
            for (const v of videos) {
                if (db.song_queue.some(s => !s.played && s.videoId === v.id)) { skippedDupe++; continue; }
                if (checkDurationLimit(v.duration)) { skippedLong++; continue; }
                const entry = { id: Date.now() + added.length, title: v.title, url: v.url, videoId: v.id,
                                duration: v.duration, requested_by: requested_by || 'dashboard', played: false };
                db.song_queue.push(entry);
                added.push(entry);
            }
            saveDB();
            io.emit('queue_update', db.song_queue.filter(s => !s.played));
            console.log(`[playlist] Added ${added.length} tracks (${skippedDupe} dupes, ${skippedLong} too long skipped)`);
            return res.json({ success: true, playlist: true, count: added.length, skippedDupe, skippedLong, entries: added });
        } catch (e) {
            console.error('[playlist] Error:', e.message);
            return res.status(500).json({ error: e.message });
        }
    }

    try {
        const video = await resolveVideoViaAPI(query);
        if (!video) return res.status(404).json({ error: 'No results found' });
        if (db.song_queue.some(s => !s.played && s.videoId === video.id))
            return res.status(409).json({ error: 'Song already in queue' });
        const durationErr = checkDurationLimit(video.duration);
        if (durationErr) return res.status(400).json({ error: durationErr });
        const entry = { id: Date.now(), title: video.title, url: video.url, videoId: video.id,
                        duration: video.duration, requested_by: requested_by || 'dashboard', played: false };
        db.song_queue.unshift(entry);
        saveDB();
        io.emit('queue_update', db.song_queue.filter(s => !s.played));
        return res.json({ success: true, entry });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/queue', async (req, res) => {
    const { query, requested_by } = req.body;
    if (!query) return res.status(400).json({ error: 'query is required' });
    try {
        const video = await resolveVideoViaAPI(query);
        if (!video) return res.status(404).json({ error: 'No results found' });
        if (db.song_queue.some(s => !s.played && s.videoId === video.id))
            return res.status(409).json({ error: 'Song already in queue' });
        const durationErr2 = checkDurationLimit(video.duration);
        if (durationErr2) return res.status(400).json({ error: durationErr2 });
        const entry = { id: Date.now(), title: video.title, url: video.url, videoId: video.id,
                        duration: video.duration, requested_by: requested_by || 'dashboard', played: false };
        db.song_queue.push(entry);
        saveDB();
        io.emit('new_song', { ...entry, requestedBy: entry.requested_by });
        res.json({ success: true, entry });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// Reorder the queue — body: { ids: [id1, id2, ...] } in desired order
app.post('/api/queue/reorder', (req, res) => {
    const { ids } = req.body;
    if (!Array.isArray(ids)) return res.status(400).json({ error: 'ids must be an array' });
    const active  = db.song_queue.filter(s => !s.played);
    const played  = db.song_queue.filter(s =>  s.played);
    const map     = new Map(active.map(s => [s.id, s]));
    const reordered = ids.map(id => map.get(parseInt(id, 10))).filter(Boolean);
    // preserve any entries that weren't in the submitted ids list
    const missing = active.filter(s => !ids.includes(s.id) && !ids.includes(String(s.id)));
    db.song_queue = [...reordered, ...missing, ...played];
    saveDB();
    io.emit('queue_update', db.song_queue.filter(s => !s.played));
    res.json({ success: true });
});

// Shuffle the queue and playlist
app.post('/api/queue/shuffle', (req, res) => {
    const active = db.song_queue.filter(s => !s.played);
    const played = db.song_queue.filter(s =>  s.played);
    for (let i = active.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [active[i], active[j]] = [active[j], active[i]];
    }
    db.song_queue = [...active, ...played];

    if (Array.isArray(db.fallback_tracks) && db.fallback_tracks.length > 1) {
        for (let i = db.fallback_tracks.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [db.fallback_tracks[i], db.fallback_tracks[j]] = [db.fallback_tracks[j], db.fallback_tracks[i]];
        }
    }

    saveDB();
    io.emit('queue_update', active);
    io.emit('fallback_playlist', { url: db.fallback_playlist_url, tracks: db.fallback_tracks || [], mode: db.fallback_mode || 'off' });
    res.json({ success: true });
});

app.delete('/api/queue/:id', (req, res) => {
    db.song_queue = db.song_queue.filter(s => s.id !== parseInt(req.params.id));
    saveDB();
    io.emit('queue_update', db.song_queue.filter(s => !s.played));
    res.json({ success: true });
});

app.delete('/api/queue', (_req, res) => {
    db.song_queue = [];
    saveDB();
    io.emit('queue_update', []);
    res.json({ success: true });
});

// ─── API: Settings ────────────────────────────────────────────────────────────
app.get('/api/settings', (_req, res) => {
    res.json({ max_song_duration: db.max_song_duration ?? 0 });
});

app.post('/api/settings', (req, res) => {
    const { max_song_duration } = req.body;
    if (max_song_duration !== undefined) {
        const n = parseFloat(max_song_duration);
        if (isNaN(n) || n < 0) return res.status(400).json({ error: 'max_song_duration must be a number >= 0' });
        db.max_song_duration = n;
    }
    saveDB();
    io.emit('settings', { max_song_duration: db.max_song_duration });
    res.json({ success: true, max_song_duration: db.max_song_duration });
});

// ─── API: History ─────────────────────────────────────────────────────────────
app.get('/api/playlist', (_req, res) => res.json(db.song_history.slice(0, 100)));

app.get('/api/history/search', (req, res) => {
    const q = (req.query.q || '').trim().toLowerCase();
    if (!q) return res.json({ count: 0, results: [] });
    const results = db.song_history.filter(s =>
        (s.title || '').toLowerCase().includes(q)
    );
    res.json({ count: results.length, results });
});

app.delete('/api/playlist', (_req, res) => {
    db.song_history = [];
    saveDB();
    io.emit('playlist_update', []);
    res.json({ success: true });
});

// ─── API: Player controls ─────────────────────────────────────────────────────
app.post('/api/controls/pause',  (_req, res) => { io.emit('pause_song');  res.json({ success: true }); });
app.post('/api/controls/resume', (_req, res) => { io.emit('resume_song'); res.json({ success: true }); });
app.post('/api/controls/skip',   (_req, res) => { io.emit('skip_song');   res.json({ success: true }); });

app.post('/api/controls/volume', (req, res) => {
    const n = parseInt(req.body.volume, 10);
    if (Number.isNaN(n)) return res.status(400).json({ error: 'volume must be 0–100' });
    const v = Math.max(0, Math.min(100, n));
    db.music_volume = v;
    saveDB();
    io.emit('music_volume', { volume: v });
    res.json({ success: true, volume: v });
});

// ─── API: Fallback playlist ───────────────────────────────────────────────────
app.get('/api/fallback-playlist', (_req, res) => {
    res.json({ url: db.fallback_playlist_url || '', tracks: db.fallback_tracks || [], mode: db.fallback_mode || 'off' });
});

app.post('/api/fallback-playlist', async (req, res) => {
    const { url, mode } = req.body;
    if (!url) {
        db.fallback_playlist_url = ''; db.fallback_tracks = []; db.fallback_mode = 'off';
        saveDB(); io.emit('fallback_playlist', { tracks: [], mode: 'off' });
        return res.json({ success: true });
    }
    const playlistId = extractPlaylistId(url);
    if (!playlistId) return res.status(400).json({ error: 'Could not extract playlist ID from URL.' });
    try {
        console.log(`[fallback-playlist] Loading playlist ${playlistId} via YouTube Data API v3...`);
        const videos = await fetchPlaylistViaAPI(playlistId);
        if (!videos.length) {
            return res.status(400).json({ error: 'Playlist loaded but contains no videos. Make sure it is public.' });
        }
        const tracks = videos.map(v => ({
            id: v.id, title: v.title, url: v.url, videoId: v.id,
            duration: v.duration, requested_by: 'playlist', played: false
        }));
        db.fallback_playlist_url = url; db.fallback_tracks = tracks; db.fallback_mode = mode || 'fallback';
        saveDB(); io.emit('fallback_playlist', { tracks, mode: db.fallback_mode });
        console.log(`[fallback-playlist] Loaded ${tracks.length} tracks`);
        res.json({ success: true, count: tracks.length });
    } catch (e) {
        console.error('[fallback-playlist] Error:', e.message);
        res.status(500).json({ error: e.message });
    }
});

app.delete('/api/fallback-playlist', (_req, res) => {
    db.fallback_playlist_url = ''; db.fallback_tracks = []; db.fallback_mode = 'off';
    saveDB(); io.emit('fallback_playlist', { tracks: [], mode: 'off' });
    res.json({ success: true });
});

// Reorder fallback playlist tracks — body: { ids: ["videoId1", "videoId2", ...] }
app.post('/api/fallback-playlist/reorder', (req, res) => {
    const { ids } = req.body;
    if (!Array.isArray(ids)) return res.status(400).json({ error: 'ids must be an array' });
    const map       = new Map((db.fallback_tracks || []).map(t => [t.id || t.videoId, t]));
    const reordered = ids.map(id => map.get(id)).filter(Boolean);
    const missing   = (db.fallback_tracks || []).filter(t => !ids.includes(t.id || t.videoId));
    db.fallback_tracks = [...reordered, ...missing];
    saveDB();
    io.emit('fallback_playlist', { url: db.fallback_playlist_url, tracks: db.fallback_tracks, mode: db.fallback_mode || 'off' });
    res.json({ success: true });
});

// ─── Boot Twitch ──────────────────────────────────────────────────────────────
{
    const envVars    = readEnvFile();
    const rawToken   = envVars.TWITCH_OAUTH || process.env.TWITCH_OAUTH || '';
    // Strip oauth: prefix — connectTwitch works with the bare token
    const savedToken = rawToken.startsWith('oauth:') ? rawToken.slice(6) : rawToken;

    if (savedToken) {
        connectTwitch(savedToken);
    }
    // No saved token → the dashboard's "Connect Twitch" button handles login.
}

// ─── Start ────────────────────────────────────────────────────────────────────
server.listen(PORT, () => {
    console.log(`\n  🎵 DJLeadBot running on http://localhost:${PORT}`);
    console.log(`  Dashboard : http://localhost:${PORT}/dashboard`);
    console.log(`  OBS source: http://localhost:${PORT}/overlay\n`);
});
