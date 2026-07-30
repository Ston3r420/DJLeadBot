/**
 * song-request/server-plugin.js
 *
 * Self-contained Song Request plugin for LeadBot.
 * Mount this into server.js with:
 *
 *   const songRequest = require('./song-request/server-plugin');
 *   songRequest.register({ app, io, db, saveDB, config, twitchClient: () => twitchClient, canControlOverlayMusic });
 *
 * The plugin owns:
 *   - DB fields:  db.song_queue, db.song_history, db.music_volume
 *   - API routes: GET/DELETE /api/queue, GET /api/playlist,
 *                 GET/POST/DELETE /api/fallback-playlist
 *   - Socket:     song_started -> queue_update + playlist_update
 *   - Twitch:     !sr, !wrongsong, !pause, !resume, !skip, !shuffle, !volume
 */

'use strict';

const https      = require('https');
const YouTubeSR  = require('youtube-sr').default;
const { Innertube } = require('youtubei.js');

let innertubeInstance = null;
async function getInnertube() {
    if (!innertubeInstance) {
        innertubeInstance = await Innertube.create().catch(e => {
            console.warn('[Innertube] Plugin init warning:', e.message);
            return null;
        });
    }
    return innertubeInstance;
}

// ─── YouTube Data API v3 & Innertube playlist fetcher ─────────────────────────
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

function iso8601ToMs(str) {
    if (!str) return 0;
    const m = str.match(/PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/);
    if (!m) return 0;
    return (parseInt(m[1]||'0',10)*3600 + parseInt(m[2]||'0',10)*60 + parseInt(m[3]||'0',10)) * 1000;
}

async function fetchPlaylistViaAPI(playlistId) {
    const apiKey = process.env.YOUTUBE_API_KEY;

    // 1. Try YouTube Data API v3 if key exists
    if (apiKey) {
        try {
            console.log(`[plugin-playlist] Attempting YouTube Data API v3 for playlist ${playlistId}...`);
            const items = [];
            let pageToken = '';
            do {
                const apiUrl = `https://www.googleapis.com/youtube/v3/playlistItems?part=snippet,contentDetails&maxResults=50&playlistId=${encodeURIComponent(playlistId)}&key=${encodeURIComponent(apiKey)}${pageToken ? '&pageToken=' + encodeURIComponent(pageToken) : ''}`;
                const data = await httpsGet(apiUrl);
                if (data.error) throw new Error(data.error.message);
                if (data.items) {
                    for (const item of data.items) {
                        const id = item.contentDetails?.videoId || item.snippet?.resourceId?.videoId;
                        const title = item.snippet?.title || 'Unknown';
                        if (id && title !== 'Private video' && title !== 'Deleted video') {
                            items.push({ id, title, url: `https://www.youtube.com/watch?v=${id}`, duration: 0 });
                        }
                    }
                }
                pageToken = data.nextPageToken;
            } while (pageToken && items.length < 5000);

            if (items.length) {
                for (let i = 0; i < items.length; i += 50) {
                    const batch = items.slice(i, i + 50);
                    const ids = batch.map(x => x.id).join(',');
                    try {
                        const vData = await httpsGet(`https://www.googleapis.com/youtube/v3/videos?part=contentDetails&id=${encodeURIComponent(ids)}&key=${encodeURIComponent(apiKey)}`);
                        if (vData.items) {
                            const durMap = new Map();
                            for (const v of vData.items) durMap.set(v.id, iso8601ToMs(v.contentDetails?.duration));
                            for (const item of batch) if (durMap.has(item.id)) item.duration = durMap.get(item.id);
                        }
                    } catch (_) {}
                }
                return items;
            }
        } catch (e) {
            console.warn(`[plugin-playlist] YouTube API warning: ${e.message}. Falling back to Innertube...`);
        }
    }

    // 2. Try Innertube
    try {
        console.log(`[plugin-playlist] Attempting Innertube for playlist ${playlistId}...`);
        const youtube = await getInnertube();
        if (youtube) {
            const playlist = await youtube.getPlaylist(playlistId);
            if (playlist && Array.isArray(playlist.videos) && playlist.videos.length) {
                let rawVideos = [...playlist.videos];
                let currentPl = playlist;
                let continuations = 0;
                while (currentPl.has_continuation && continuations < 50) {
                    try {
                        currentPl = await currentPl.getContinuation();
                        if (currentPl.videos && currentPl.videos.length) {
                            rawVideos.push(...currentPl.videos);
                        } else {
                            break;
                        }
                    } catch (contErr) {
                        console.warn(`[plugin-playlist] Innertube continuation ended: ${contErr.message}`);
                        break;
                    }
                    continuations++;
                }

                const result = [];
                for (const v of rawVideos) {
                    const id = v.content_id || v.id || v.endpoint?.payload?.videoId || v.videoId;
                    const title = v.metadata?.title?.text || v.title?.text || v.title?.toString() || 'Unknown';
                    const duration = (v.duration?.seconds || v.length_seconds || 0) * 1000;
                    if (id && title !== 'Private video' && title !== 'Deleted video') {
                        result.push({ id, title, url: `https://www.youtube.com/watch?v=${id}`, duration });
                    }
                }
                if (result.length) return result;
            }
        }
    } catch (e) {
        console.warn(`[plugin-playlist] Innertube warning: ${e.message}`);
    }

    // 3. Fallback to youtube-sr
    try {
        const url = `https://www.youtube.com/playlist?list=${playlistId}`;
        const playlist = await YouTubeSR.getPlaylist(url, { fetchAll: true });
        if (playlist && Array.isArray(playlist.videos) && playlist.videos.length) {
            return playlist.videos.filter(v => v?.id).map(v => ({
                id:       v.id,
                title:    v.title || 'Unknown',
                url:      `https://www.youtube.com/watch?v=${v.id}`,
                duration: v.duration ? v.duration * 1000 : 0
            }));
        }
    } catch (_) {}

    throw new Error('Playlist not found or contains no videos. Make sure it is public and the URL is correct.');
}

/**
 * Look up a single video by ID or URL via YouTube Data API v3.
 * Returns { id, title, url, duration } or null if not found.
 */
async function fetchVideoByIdViaAPI(videoId) {
    const apiKey = process.env.YOUTUBE_API_KEY;
    if (!apiKey) throw new Error('YOUTUBE_API_KEY is not set in your .env file.');
    const data = await httpsGet(
        `https://www.googleapis.com/youtube/v3/videos?part=snippet,contentDetails` +
        `&id=${encodeURIComponent(videoId)}&key=${encodeURIComponent(apiKey)}`
    );
    if (data.error) throw new Error(`YouTube API error: ${data.error.message}`);
    const v = data.items?.[0];
    if (!v) return null;
    return { id: v.id, title: v.snippet.title, url: `https://www.youtube.com/watch?v=${v.id}`, duration: iso8601ToMs(v.contentDetails?.duration) };
}

/**
 * Search YouTube for a query string using youtube-sr (no API key, no quota).
 * Returns the top result as { id, title, url, duration } or null.
 *
 * Results are cached in memory for 24 hours so the same search never runs twice.
 */
const searchCache = new Map(); // query → { result, expiresAt }

async function searchVideoViaAPI(query) {
    const key    = query.trim().toLowerCase();
    const now    = Date.now();
    const cached = searchCache.get(key);
    if (cached && cached.expiresAt > now) return cached.result;

    const video = await YouTubeSR.searchOne(query, 'video');
    const result = video ? {
        id:       video.id,
        title:    video.title,
        url:      `https://www.youtube.com/watch?v=${video.id}`,
        duration: video.duration ? video.duration * 1000 : 0
    } : null;

    searchCache.set(key, { result, expiresAt: now + 24 * 60 * 60 * 1000 });
    return result;
}

/**
 * Resolve any YouTube URL or search query to a video object via the Data API.
 * Accepts: youtube.com/watch?v=..., youtu.be/..., or a plain search string.
 */
async function resolveVideoViaAPI(query) {
    // Extract video ID from URL
    let videoId = null;
    const watchMatch = query.match(/[?&]v=([^&]+)/);
    const shortMatch = query.match(/youtu\.be\/([^?&]+)/);
    if (watchMatch) videoId = watchMatch[1];
    else if (shortMatch) videoId = shortMatch[1];

    if (videoId) return fetchVideoByIdViaAPI(videoId);
    return searchVideoViaAPI(query);
}

function extractPlaylistId(url) {
    if (!url) return null;
    const m = url.match(/[?&]list=([^&]+)/);
    if (m) return m[1];
    if (/^[a-zA-Z0-9_-]{10,60}$/.test(url.trim())) return url.trim();
    return null;
}

// ─── DB helpers ───────────────────────────────────────────────────────────────

function initDb(db) {
    if (!Array.isArray(db.song_queue))   db.song_queue   = [];
    if (!Array.isArray(db.song_history)) db.song_history = [];
    if (typeof db.music_volume !== 'number' || Number.isNaN(db.music_volume)) db.music_volume = 100;
}

function archiveSongRequest(db, song) {
    if (!song) return;
    const archived = { ...song, played: true, played_at: new Date().toISOString() };
    if (!Array.isArray(db.song_history)) db.song_history = [];
    db.song_history.unshift(archived);
    // No cap — every play is kept permanently
}

// ─── Twitch chat handler ──────────────────────────────────────────────────────

/**
 * Call this from inside twitchClient.on('message', ...) BEFORE your other handlers.
 * Returns true if the command was consumed (caller should return early).
 */
async function handleChatMessage({ channel, tags, trigger, args, username }, { io, db, saveDB, config, canControlOverlayMusic, getTwitchClient }) {
    const twitchClient = getTwitchClient();

    // !wrongsong — lets the requester remove their own last request
    if (trigger === 'wrongsong') {
        const idx = [...db.song_queue].reverse().findIndex(s => !s.played && s.requested_by === username);
        if (idx === -1) {
            twitchClient?.say(channel, `@${username} you don't have any songs in the queue.`);
            return true;
        }
        const realIdx = db.song_queue.length - 1 - idx;
        const removed = db.song_queue.splice(realIdx, 1)[0];
        saveDB();
        io.emit('queue_update', db.song_queue.filter(s => !s.played));
        twitchClient?.say(channel, `@${username} removed "${removed.title}" from the queue.`);
        return true;
    }

    // !pause — mods / broadcaster only
    if (trigger === 'pause') {
        if (!canControlOverlayMusic(tags)) return true;
        io.emit('pause_song');
        twitchClient?.say(channel, `@${username} paused the music.`);
        return true;
    }

    // !resume — mods / broadcaster only
    if (trigger === 'resume') {
        if (!canControlOverlayMusic(tags)) return true;
        io.emit('resume_song');
        twitchClient?.say(channel, `@${username} resumed the music.`);
        return true;
    }

    // !skip — mods / broadcaster only
    if (trigger === 'skip') {
        if (!canControlOverlayMusic(tags)) return true;
        io.emit('skip_song');
        twitchClient?.say(channel, `@${username} skipped the current song.`);
        return true;
    }

    // !shuffle — mods / broadcaster only
    if (trigger === 'shuffle') {
        if (!canControlOverlayMusic(tags)) return true;
        const active = db.song_queue.filter(s => !s.played);
        const played = db.song_queue.filter(s => s.played);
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
        twitchClient?.say(channel, `🔀 Queue and playlist shuffled!`);
        return true;
    }

    // !volume — mods / broadcaster only
    if (trigger === 'volume') {
        if (!canControlOverlayMusic(tags)) return true;
        if (!args.length || args[0] === '') {
            const lv = typeof db.music_volume === 'number' ? db.music_volume : 100;
            twitchClient?.say(channel, `🎚 Song volume is ${lv}% (mods: !volume 0–100)`);
            return true;
        }
        const n = parseInt(args[0], 10);
        if (Number.isNaN(n)) {
            twitchClient?.say(channel, 'Use a number from 0–100 — e.g. !volume 50');
            return true;
        }
        const v = Math.max(0, Math.min(100, n));
        db.music_volume = v;
        saveDB();
        io.emit('music_volume', { volume: v });
        twitchClient?.say(channel, `🎚 Song volume set to ${v}%`);
        return true;
    }

    // !sr <query or YouTube URL or Playlist URL>
    if (trigger === 'sr') {
        const query = args.join(' ');
        if (!query) return true;

        if (/[?&]list=/.test(query)) {
            const playlistId = extractPlaylistId(query);
            if (playlistId) {
                try {
                    const videos = await fetchPlaylistViaAPI(playlistId);
                    if (videos && videos.length) {
                        const added = [];
                        let skippedDupe = 0, skippedLong = 0;
                        for (const v of videos) {
                            if (db.song_queue.some(s => !s.played && s.videoId === v.id)) { skippedDupe++; continue; }
                            const limitMin = db.max_song_duration ?? 0;
                            if (limitMin && v.duration && v.duration > limitMin * 60 * 1000) { skippedLong++; continue; }
                            const entry = { id: Date.now() + added.length, title: v.title, url: v.url, videoId: v.id,
                                            duration: v.duration, requested_by: username, played: false };
                            db.song_queue.push(entry);
                            added.push(entry);
                            io.emit('new_song', { ...entry, requestedBy: entry.requested_by });
                        }
                        saveDB();
                        io.emit('queue_update', db.song_queue.filter(s => !s.played));
                        twitchClient?.say(channel, `@${username} added ${added.length} songs from playlist to the queue!`);
                        return true;
                    }
                } catch (e) {
                    console.error('[!sr playlist error]:', e.message);
                }
            }
        }

        try {
            const video = await resolveVideoViaAPI(query);
            if (video) {
                const alreadyQueued = db.song_queue.some(s => !s.played && s.videoId === video.id);
                if (alreadyQueued) {
                    twitchClient?.say(channel, `@${username} that song is already in the queue!`);
                    return true;
                }
                const limitMin = db.max_song_duration ?? 0;
                if (limitMin && video.duration) {
                    const limitMs = limitMin * 60 * 1000;
                    if (video.duration > limitMs) {
                        const m = Math.floor(video.duration / 60000);
                        const s = Math.floor((video.duration % 60000) / 1000);
                        twitchClient?.say(channel, `@${username} that song is too long (${m}:${String(s).padStart(2,'0')}) — max is ${limitMin} min.`);
                        return true;
                    }
                }
                const entry = {
                    id:           Date.now(),
                    title:        video.title,
                    url:          video.url,
                    videoId:      video.id,
                    duration:     video.duration,
                    requested_by: username,
                    played:       false
                };
                // push → goes to end of queue
                db.song_queue.push(entry);
                saveDB();
                io.emit('queue_update', db.song_queue.filter(s => !s.played));
                twitchClient?.say(channel, `@${username} added to the queue: ${video.title}`);
            } else {
                twitchClient?.say(channel, `@${username} no results found for that song!`);
            }
        } catch (err) {
            console.error('[sr] Error:', err.message);
            twitchClient?.say(channel, `@${username} ${err.message}`);
        }
        return true;
    }

    return false; // not a song command
}

// ─── Register function ────────────────────────────────────────────────────────

function register({ app, io, db, saveDB, config, getTwitchClient, canControlOverlayMusic }) {
    // Ensure DB fields exist
    initDb(db);

    // ── Socket: song_started ──────────────────────────────────────────────────
    io.on('connection', (socket) => {
        // Send current state to freshly connected overlay
        socket.emit('queue_update',    db.song_queue.filter(s => !s.played));
        socket.emit('playlist_update', db.song_history || []);
        socket.emit('music_volume',    { volume: Math.max(0, Math.min(100, db.music_volume ?? 100)) });

        socket.on('song_started', (data) => {
            const id = parseInt(data?.id, 10);
            if (Number.isNaN(id)) return;
            const song   = db.song_queue.find(e => e.id === id);
            const before = db.song_queue.length;
            db.song_queue = db.song_queue.filter(e => e.id !== id);
            if (db.song_queue.length !== before) {
                archiveSongRequest(db, song);
                saveDB();
                io.emit('queue_update',    db.song_queue.filter(s => !s.played));
                io.emit('playlist_update', db.song_history || []);
            }
        });
    });

    // ── REST: current queue ───────────────────────────────────────────────────
    app.get('/api/queue', (req, res) => res.json(db.song_queue.filter(s => !s.played)));

    app.delete('/api/queue/:id', (req, res) => {
        db.song_queue = db.song_queue.filter(s => s.id !== parseInt(req.params.id));
        saveDB();
        io.emit('queue_update', db.song_queue.filter(s => !s.played));
        res.json({ success: true });
    });

    app.delete('/api/queue', (req, res) => {
        db.song_queue = [];
        saveDB();
        io.emit('queue_update', []);
        res.json({ success: true });
    });

    // ── REST: play history ────────────────────────────────────────────────────
    app.get('/api/playlist', (req, res) => res.json((db.song_history || []).slice(0, 100)));

    app.delete('/api/playlist', (req, res) => {
        db.song_history = [];
        saveDB();
        io.emit('playlist_update', []);
        res.json({ success: true });
    });

    // ── REST: fallback playlist ───────────────────────────────────────────────
    function enqueuePluginPlaylistTracks(tracks) {
        if (!Array.isArray(tracks) || !tracks.length) return { count: 0, skippedDupe: 0, skippedLong: 0 };
        const added = [];
        let skippedDupe = 0, skippedLong = 0;
        for (const v of tracks) {
            const videoId = v.videoId || v.id;
            if (db.song_queue.some(s => !s.played && s.videoId === videoId)) { skippedDupe++; continue; }
            const limitMin = db.max_song_duration ?? 0;
            if (limitMin && v.duration && v.duration > limitMin * 60 * 1000) { skippedLong++; continue; }
            const entry = {
                id: Date.now() + added.length,
                title: v.title || 'Unknown',
                url: v.url || `https://www.youtube.com/watch?v=${videoId}`,
                videoId,
                duration: v.duration || 0,
                requested_by: 'playlist',
                played: false
            };
            db.song_queue.push(entry);
            added.push(entry);
            io.emit('new_song', { ...entry, requestedBy: entry.requested_by });
        }
        if (added.length > 0) {
            io.emit('queue_update', db.song_queue.filter(s => !s.played));
        }
        return { count: added.length, skippedDupe, skippedLong };
    }

    app.get('/api/fallback-playlist', (req, res) => {
        res.json({
            url:    db.fallback_playlist_url || '',
            tracks: db.fallback_tracks       || [],
            mode:   db.fallback_mode         || 'off'
        });
    });

    app.post('/api/fallback-playlist', async (req, res) => {
        const { url, mode, forceReload } = req.body;
        if (!url) {
            db.fallback_playlist_url = '';
            db.fallback_tracks       = [];
            db.fallback_mode         = 'off';
            saveDB();
            io.emit('fallback_playlist', { url: '', tracks: [], mode: 'off' });
            return res.json({ success: true });
        }
        const playlistId = extractPlaylistId(url);
        if (!playlistId) return res.status(400).json({ error: 'Could not extract playlist ID from URL.' });

        if (!forceReload && db.fallback_playlist_url === url && Array.isArray(db.fallback_tracks) && db.fallback_tracks.length > 0) {
            db.fallback_mode = mode || 'fallback';
            let enqueued = { count: 0 };
            if (db.fallback_mode !== 'off') {
                enqueued = enqueuePluginPlaylistTracks(db.fallback_tracks);
            }
            saveDB();
            io.emit('fallback_playlist', { url: db.fallback_playlist_url, tracks: db.fallback_tracks, mode: db.fallback_mode });
            return res.json({ success: true, count: db.fallback_tracks.length, enqueuedCount: enqueued.count, cached: true });
        }

        try {
            console.log(`[fallback-playlist] Loading playlist ${playlistId}...`);
            const videos = await fetchPlaylistViaAPI(playlistId);
            if (!videos.length)
                return res.status(400).json({ error: 'Playlist loaded but contains no videos. Make sure it is public.' });
            const tracks = videos.map(v => ({
                id: v.id, title: v.title, url: v.url, videoId: v.id,
                duration: v.duration, requested_by: 'playlist', played: false
            }));
            db.fallback_playlist_url = url;
            db.fallback_tracks       = tracks;
            db.fallback_mode         = mode || 'fallback';

            let enqueued = { count: 0 };
            if (db.fallback_mode !== 'off') {
                enqueued = enqueuePluginPlaylistTracks(tracks);
            }

            saveDB();
            io.emit('fallback_playlist', { url: db.fallback_playlist_url, tracks: db.fallback_tracks, mode: db.fallback_mode });
            console.log(`[fallback-playlist] Loaded ${tracks.length} tracks (${enqueued.count} added to queue)`);
            res.json({ success: true, count: tracks.length, enqueuedCount: enqueued.count });
        } catch (e) {
            console.error('[fallback-playlist] Error:', e.message);
            res.status(500).json({ error: e.message });
        }
    });

    app.post('/api/fallback-playlist/enqueue-all', (req, res) => {
        const tracks = db.fallback_tracks || [];
        if (!tracks.length) return res.status(400).json({ error: 'No playlist tracks available to enqueue.' });
        const enqueued = enqueuePluginPlaylistTracks(tracks);
        saveDB();
        res.json({ success: true, count: enqueued.count, skippedDupe: enqueued.skippedDupe, skippedLong: enqueued.skippedLong });
    });

    app.delete('/api/fallback-playlist', (req, res) => {
        db.fallback_playlist_url = '';
        db.fallback_tracks       = [];
        db.fallback_mode         = 'off';
        saveDB();
        io.emit('fallback_playlist', { url: '', tracks: [], mode: 'off' });
        res.json({ success: true });
    });
}

module.exports = { register, handleChatMessage, initDb, archiveSongRequest };
