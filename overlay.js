/**
 * DJLeadBot overlay script.
 * Used by song-request/overlay.html (served at /song-request/overlay.html).
 *
 * Handles: YouTube IFrame player, queue consumption, fallback playlist,
 *          song display widget, pause/resume/volume socket events.
 */

/* global io, YT */

const socket = io();

// ── DOM refs ─────────────────────────────────────────────────────────────────
const songDisplay  = document.getElementById('songDisplay');
const songTitle    = document.getElementById('songTitle');
const requestedBy  = document.getElementById('requestedBy');
const songProgress = document.getElementById('songProgress');

// ── State ─────────────────────────────────────────────────────────────────────
let songQueue       = [];
let fallbackPlaylist = [];
let fallbackIndex   = 0;
let fallbackMode    = 'off'; // 'off' | 'fallback' | 'override'
let isPlaying       = false;
let player;
let musicVolume     = 100;
let youtubeDuckUntil  = 0;
let duckRestoreTimer  = null;
let volumeKickTimeout = null;

// ── YouTube helpers ───────────────────────────────────────────────────────────

function youtubeOriginForEmbed() {
    try {
        const o = location.origin;
        if (o && o !== 'null' && !/^file:/i.test(o)) return o;
    } catch (_) { /* OBS / restrictive contexts */ }
    return 'http://127.0.0.1';
}

function kickYoutubeVolumeForMs(durationMs = 8500, stepMs = 200) {
    if (volumeKickTimeout) clearTimeout(volumeKickTimeout);
    const stopAt = Date.now() + durationMs;
    const step = () => {
        applyYtVolume();
        if (Date.now() < stopAt) volumeKickTimeout = setTimeout(step, stepMs);
        else volumeKickTimeout = null;
    };
    volumeKickTimeout = setTimeout(step, 0);
}

function applyYtVolume() {
    if (!player?.setVolume) return;
    let base = Math.max(0, Math.min(100, Math.round(Number(musicVolume) || 100)));
    let v = base;
    if (Date.now() < youtubeDuckUntil) v = Math.max(4, Math.round(base * 0.2));
    try { player.setVolume(v); } catch (_) {}
}

function duckYoutubeForWalkOn(durationSec) {
    if (!player?.setVolume) return;
    if (duckRestoreTimer) { clearTimeout(duckRestoreTimer); duckRestoreTimer = null; }
    const sec = Math.min(120, Math.max(3, Number(durationSec) || 10));
    youtubeDuckUntil = Date.now() + sec * 1000;
    applyYtVolume();
    kickYoutubeVolumeForMs(sec * 1000 + 2000, 200);
    duckRestoreTimer = setTimeout(() => {
        youtubeDuckUntil = 0;
        duckRestoreTimer = null;
        applyYtVolume();
        kickYoutubeVolumeForMs(4000, 200);
    }, sec * 1000);
}

// ── YouTube IFrame API ────────────────────────────────────────────────────────

window.onYouTubeIframeAPIReady = function () {
    const origin = youtubeOriginForEmbed();
    player = new YT.Player('playerContainer', {
        height: '360',
        width:  '640',
        videoId: '',
        playerVars: { autoplay: 1, controls: 0, disablekb: 1, enablejsapi: 1, playsinline: 1, rel: 0, origin },
        events: {
            onReady: () => {
                applyYtVolume();
                kickYoutubeVolumeForMs(5000, 200);
                checkQueue();
            },
            onStateChange: (e) => {
                if (e.data === YT.PlayerState.ENDED) {
                    isPlaying = false;
                    songDisplay.classList.add('hidden');
                    setTimeout(checkQueue, 2000);
                }
                if (e.data === YT.PlayerState.PLAYING || e.data === YT.PlayerState.BUFFERING)
                    applyYtVolume();
            },
            onError: () => { isPlaying = false; checkQueue(); }
        }
    });
};

// ── Queue logic ───────────────────────────────────────────────────────────────

function normalizeQueueEntry(song) {
    return { ...song, requestedBy: song?.requestedBy || song?.requested_by || '' };
}

function checkQueue() {
    if (isPlaying || !player?.loadVideoById) return;

    if (fallbackMode === 'override' && fallbackPlaylist.length > 0) {
        const song = { ...fallbackPlaylist[fallbackIndex], __fallback: true };
        fallbackIndex = (fallbackIndex + 1) % fallbackPlaylist.length;
        playSong(song);
        return;
    }
    if (songQueue.length > 0) {
        playSong(songQueue.shift());
        return;
    }
    if (fallbackMode === 'fallback' && fallbackPlaylist.length > 0) {
        const song = { ...fallbackPlaylist[fallbackIndex], __fallback: true };
        fallbackIndex = (fallbackIndex + 1) % fallbackPlaylist.length;
        playSong(song);
    }
}

function playSong(song) {
    const entry = normalizeQueueEntry(song);
    isPlaying = true;
    songTitle.innerText    = entry.title;
    requestedBy.innerText  = `Requested by ${entry.requestedBy || 'unknown'}`;
    songDisplay.classList.remove('hidden');
    if (entry.id != null && !entry.__fallback) socket.emit('song_started', { id: entry.id });
    player.loadVideoById(entry.videoId);
    applyYtVolume();
    kickYoutubeVolumeForMs(12000, 200);

    if (window.progressInterval) clearInterval(window.progressInterval);
    window.progressInterval = setInterval(() => {
        if (player?.getCurrentTime) {
            const pct = (player.getCurrentTime() / player.getDuration()) * 100;
            if (!isNaN(pct)) songProgress.style.width = `${pct}%`;
        }
    }, 500);
}

// ── Socket events ─────────────────────────────────────────────────────────────

socket.on('music_volume', (data) => {
    const raw = parseInt(data?.volume, 10);
    musicVolume = Number.isNaN(raw) ? 100 : Math.max(0, Math.min(100, raw));
    applyYtVolume();
    kickYoutubeVolumeForMs(6000, 200);
});

socket.on('new_song', (song) => {
    songQueue.push(song);
    if (!isPlaying) checkQueue();
});

socket.on('queue_update', (queue) => {
    songQueue = Array.isArray(queue) ? queue.map(normalizeQueueEntry) : [];
    if (!isPlaying) checkQueue();
});

socket.on('pause_song',  () => { if (player?.pauseVideo) player.pauseVideo(); });
socket.on('resume_song', () => {
    if (!player) return;
    try {
        const state = typeof player.getPlayerState === 'function' ? player.getPlayerState() : -1;
        // 2 = PAUSED, -1 = unstarted, 5 = cued
        if (state === 2) {
            player.playVideo();
        } else if (!isPlaying) {
            checkQueue();
        } else {
            player.playVideo();
        }
    } catch (_) {
        if (!isPlaying) checkQueue();
    }
});

socket.on('skip_song', () => {
    if (window.progressInterval) { clearInterval(window.progressInterval); window.progressInterval = null; }
    songProgress.style.width = '0%';
    isPlaying = false;
    if (player?.stopVideo) player.stopVideo();
    songDisplay.classList.add('hidden');
    setTimeout(checkQueue, 500);
});

socket.on('fallback_playlist', (data) => {
    const tracks = Array.isArray(data) ? data : (data?.tracks || []);
    const mode   = data?.mode || 'off';
    fallbackPlaylist = tracks.map(normalizeQueueEntry);
    fallbackMode     = mode;
    fallbackIndex    = 0;
    if (mode === 'override' && player?.stopVideo) {
        isPlaying = false;
        player.stopVideo();
        songDisplay.classList.add('hidden');
        if (window.progressInterval) clearInterval(window.progressInterval);
        setTimeout(checkQueue, 500);
    } else if (mode === 'off') {
        fallbackPlaylist = [];
    }
    if (!isPlaying) checkQueue();
});

// Duck YouTube during walk-on alerts
socket.on('walk_on', (data) => {
    const durationSec = Math.min(120, Math.max(3, parseFloat(data.duration) || 10));
    duckYoutubeForWalkOn(durationSec);
});

// ── Preview mode (append ?preview=1 to URL) ───────────────────────────────────
(function overlayPreviewMode() {
    const raw = new URLSearchParams(location.search).get('preview');
    if (raw !== '1' && raw !== 'true') return;
    songDisplay.classList.remove('hidden');
    songTitle.textContent    = 'Preview — Song title';
    requestedBy.textContent  = 'Requested by: preview_viewer';
    songProgress.style.width = '42%';
})();
