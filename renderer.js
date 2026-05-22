// Renderer logic for mp4shout.
// Live audio preview is done with WebAudio (a GainNode in front of the destination).
// Loudness sampling buttons jump the <video> to a timestamp and play 3 seconds.

const $ = (id) => document.getElementById(id);

const els = {
    openBtn: $('openBtn'),
    filePath: $('filePath'),
    video: $('video'),
    gain: $('gain'),
    gainValue: $('gainValue'),
    resetBtn: $('resetBtn'),
    previewQuietest: $('previewQuietest'),
    previewAverage: $('previewAverage'),
    previewLoudest: $('previewLoudest'),
    analyzeStatus: $('analyzeStatus'),
    saveAsBtn: $('saveAsBtn'),
    overwriteBtn: $('overwriteBtn'),
    exportProgress: $('exportProgress'),
    exportStatus: $('exportStatus'),
};

const state = {
    file: null,
    probe: null,
    loudness: null,       // [{t, rms_db}]
    markers: null,        // {quietest, average, loudest} times in seconds
    audioCtx: null,
    sourceNode: null,
    gainNode: null,
    previewStop: null,    // function to cancel an in-flight 3s preview
};

// ---------- audio graph ----------

function ensureAudioGraph() {
    if (state.audioCtx) return;
    state.audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    state.sourceNode = state.audioCtx.createMediaElementSource(els.video);
    state.gainNode = state.audioCtx.createGain();
    state.sourceNode.connect(state.gainNode).connect(state.audioCtx.destination);
    applyGain();
}

function applyGain() {
    const db = parseFloat(els.gain.value);
    els.gainValue.textContent = `${db >= 0 ? '+' : ''}${db.toFixed(1)} dB`;
    if (state.gainNode) {
        const linear = Math.pow(10, db / 20);
        state.gainNode.gain.setTargetAtTime(linear, state.audioCtx.currentTime, 0.01);
    }
}

els.gain.addEventListener('input', applyGain);
els.resetBtn.addEventListener('click', () => {
    els.gain.value = '0';
    applyGain();
});

// ---------- file open ----------

function fileToUrl(p) {
    // Build a file:// URL from an absolute path on any platform.
    let normalized = p.replace(/\\/g, '/');
    if (/^[A-Za-z]:\//.test(normalized)) normalized = '/' + normalized;
    return 'file://' + normalized.split('/').map(encodeURIComponent).join('/').replace(/%3A/gi, ':');
}

async function loadFile(filePath) {
    state.file = filePath;
    els.filePath.textContent = filePath;
    els.filePath.classList.remove('muted');

    // Reset previous state.
    if (state.previewStop) { state.previewStop(); state.previewStop = null; }
    state.loudness = null;
    state.markers = null;
    setPreviewEnabled(false);
    els.saveAsBtn.disabled = true;
    els.overwriteBtn.disabled = true;

    els.video.src = fileToUrl(filePath);
    els.video.load();

    ensureAudioGraph();
    if (state.audioCtx.state === 'suspended') {
        try { await state.audioCtx.resume(); } catch (_) {}
    }

    try {
        state.probe = await window.api.probe(filePath);
    } catch (err) {
        els.analyzeStatus.textContent = `probe failed: ${err.message}`;
        return;
    }

    els.saveAsBtn.disabled = false;
    els.overwriteBtn.disabled = false;

    // Kick off loudness analysis in the background.
    analyze();
}

els.openBtn.addEventListener('click', async () => {
    const f = await window.api.pickVideo();
    if (f) loadFile(f);
});

// ---------- loudness analysis ----------

function setPreviewEnabled(on) {
    els.previewQuietest.disabled = !on;
    els.previewAverage.disabled = !on;
    els.previewLoudest.disabled = !on;
}

function computeMarkers(windows) {
    // windows: [{t, rms_db}]. -Infinity means pure silence.
    const nonSilent = windows.filter((w) => isFinite(w.rms_db) && w.rms_db > -60);
    if (nonSilent.length === 0) return null;

    // Loudest: simple max.
    let loudest = nonSilent[0];
    for (const w of nonSilent) if (w.rms_db > loudest.rms_db) loudest = w;

    // Quietest non-silent: simple min.
    let quietest = nonSilent[0];
    for (const w of nonSilent) if (w.rms_db < quietest.rms_db) quietest = w;

    // Average: window closest to the median.
    const sorted = [...nonSilent].sort((a, b) => a.rms_db - b.rms_db);
    const median = sorted[Math.floor(sorted.length / 2)].rms_db;
    let average = sorted[0];
    let bestDiff = Infinity;
    for (const w of nonSilent) {
        const d = Math.abs(w.rms_db - median);
        if (d < bestDiff) { bestDiff = d; average = w; }
    }

    return {
        quietest: quietest.t,
        average: average.t,
        loudest: loudest.t,
        stats: { quietestDb: quietest.rms_db, averageDb: average.rms_db, loudestDb: loudest.rms_db },
    };
}

async function analyze() {
    els.analyzeStatus.textContent = 'Analyzing loudness…';
    try {
        const sr = (state.probe && state.probe.sampleRate) || 48000;
        const windows = await window.api.analyzeLoudness(state.file, sr);
        state.loudness = windows;
        state.markers = computeMarkers(windows);
        if (!state.markers) {
            els.analyzeStatus.textContent = 'No non-silent audio detected.';
            return;
        }
        const s = state.markers.stats;
        els.analyzeStatus.textContent =
            `quiet ${s.quietestDb.toFixed(1)} dB · avg ${s.averageDb.toFixed(1)} dB · loud ${s.loudestDb.toFixed(1)} dB`;
        setPreviewEnabled(true);
    } catch (err) {
        els.analyzeStatus.textContent = `analyze failed: ${err.message}`;
    }
}

// ---------- 3-second previews ----------

function previewClip(startSec) {
    if (state.previewStop) state.previewStop();

    const duration = state.probe && state.probe.duration ? state.probe.duration : Infinity;
    const start = Math.max(0, Math.min(startSec, Math.max(0, duration - 3)));
    els.video.currentTime = start;

    const playPromise = els.video.play();
    if (playPromise && playPromise.catch) playPromise.catch(() => {});

    const endAt = start + 3;
    let cancelled = false;

    const onTime = () => {
        if (cancelled) return;
        if (els.video.currentTime >= endAt) {
            els.video.pause();
            cleanup();
        }
    };
    const cleanup = () => {
        els.video.removeEventListener('timeupdate', onTime);
        state.previewStop = null;
    };

    els.video.addEventListener('timeupdate', onTime);
    state.previewStop = () => {
        cancelled = true;
        cleanup();
        els.video.pause();
    };
}

els.previewQuietest.addEventListener('click', () => state.markers && previewClip(state.markers.quietest));
els.previewAverage.addEventListener('click', () => state.markers && previewClip(state.markers.average));
els.previewLoudest.addEventListener('click', () => state.markers && previewClip(state.markers.loudest));

// ---------- export ----------

function setExportingUI(on) {
    els.openBtn.disabled = on;
    els.saveAsBtn.disabled = on;
    els.overwriteBtn.disabled = on;
    els.exportProgress.style.display = on ? '' : 'none';
    els.exportProgress.value = 0;
}

async function doExport(mode) {
    if (!state.file) return;
    const gainDb = parseFloat(els.gain.value);

    let output = null;
    if (mode === 'saveas') {
        const dot = state.file.lastIndexOf('.');
        const stem = dot > 0 ? state.file.slice(0, dot) : state.file;
        const ext = dot > 0 ? state.file.slice(dot) : '.mp4';
        const suggested = `${stem} (vol ${gainDb >= 0 ? '+' : ''}${gainDb.toFixed(1)}dB)${ext}`;
        output = await window.api.pickSaveTarget(suggested);
        if (!output) return;
    } else if (mode === 'overwrite') {
        const ok = await window.api.confirmOverwrite(state.file);
        if (!ok) return;
    }

    setExportingUI(true);
    els.exportStatus.textContent = 'Exporting…';
    const offProgress = window.api.onExportProgress((p) => {
        els.exportProgress.value = p;
    });

    try {
        const result = await window.api.exportFile({ input: state.file, mode, gainDb, output });
        els.exportStatus.textContent = `Done: ${result}`;
        if (mode === 'overwrite') {
            // Reload the now-overwritten file so the player picks up the new audio.
            const wasTime = els.video.currentTime;
            els.video.src = '';
            // Slight delay so the OS releases the handle.
            setTimeout(() => {
                els.video.src = fileToUrl(result) + `?t=${Date.now()}`;
                els.video.load();
                els.video.currentTime = wasTime;
            }, 250);
            // The exported file already has the gain baked in; reset slider.
            els.gain.value = '0';
            applyGain();
        }
    } catch (err) {
        els.exportStatus.textContent = `Export failed: ${err.message}`;
    } finally {
        offProgress && offProgress();
        setExportingUI(false);
    }
}

els.saveAsBtn.addEventListener('click', () => doExport('saveas'));
els.overwriteBtn.addEventListener('click', () => doExport('overwrite'));

// Initial label.
applyGain();
