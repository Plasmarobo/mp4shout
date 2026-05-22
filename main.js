const { app, BrowserWindow, ipcMain, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');

// ffmpeg-static / ffprobe-static give us bundled binaries.
const ffmpegPath = require('ffmpeg-static');
const ffprobeStatic = require('ffprobe-static');
const ffprobePath = ffprobeStatic.path;

let mainWindow;

function createWindow() {
    mainWindow = new BrowserWindow({
        width: 1100,
        height: 780,
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
            // Needed so the <video> element can load a local file:// path.
            webSecurity: true,
        },
    });
    mainWindow.setMenuBarVisibility(false);
    mainWindow.loadFile('index.html');
}

app.whenReady().then(createWindow);

app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
});

// ---------- helpers ----------

function runCapture(bin, args) {
    return new Promise((resolve, reject) => {
        const proc = spawn(bin, args);
        let stdout = '';
        let stderr = '';
        proc.stdout.on('data', (d) => (stdout += d.toString()));
        proc.stderr.on('data', (d) => (stderr += d.toString()));
        proc.on('error', reject);
        proc.on('close', (code) => {
            if (code === 0) resolve({ stdout, stderr });
            else reject(new Error(`${path.basename(bin)} exited ${code}\n${stderr}`));
        });
    });
}

function ffprobeJson(file) {
    return runCapture(ffprobePath, [
        '-v', 'error',
        '-print_format', 'json',
        '-show_format',
        '-show_streams',
        file,
    ]).then(({ stdout }) => JSON.parse(stdout));
}

// ---------- IPC handlers ----------

ipcMain.handle('pick-video', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
        title: 'Open video',
        properties: ['openFile'],
        filters: [
            { name: 'Video', extensions: ['mp4', 'mov', 'mkv', 'webm', 'avi', 'm4v'] },
            { name: 'All Files', extensions: ['*'] },
        ],
    });
    if (res.canceled || res.filePaths.length === 0) return null;
    return res.filePaths[0];
});

ipcMain.handle('probe', async (_evt, file) => {
    const info = await ffprobeJson(file);
    const audio = (info.streams || []).find((s) => s.codec_type === 'audio');
    const video = (info.streams || []).find((s) => s.codec_type === 'video');
    return {
        duration: parseFloat(info.format && info.format.duration) || 0,
        audioCodec: audio && audio.codec_name,
        audioBitrate: audio && (parseInt(audio.bit_rate, 10) || null),
        sampleRate: audio && parseInt(audio.sample_rate, 10),
        channels: audio && audio.channels,
        videoCodec: video && video.codec_name,
        size: info.format && parseInt(info.format.size, 10),
    };
});

/**
 * Walk the audio in 1-second windows and read the RMS level for each window
 * via the astats + ametadata filters. Returns [{t, rms_db}, ...].
 */
ipcMain.handle('analyze-loudness', async (_evt, file, sampleRate) => {
    const sr = sampleRate || 48000;
    const windowSamples = sr; // 1-second window

    const args = [
        '-nostats', '-hide_banner',
        '-i', file,
        '-vn',
        '-map', '0:a:0',
        '-af',
        `asetnsamples=n=${windowSamples}:p=0,astats=metadata=1:reset=1,ametadata=print:key=lavfi.astats.Overall.RMS_level`,
        '-f', 'null', '-',
    ];

    const { stdout, stderr } = await runCapture(ffmpegPath, args);

    // ametadata=print writes lines like:
    //   frame:0    pts:0       pts_time:0
    //   lavfi.astats.Overall.RMS_level=-23.456789
    // Depending on the ffmpeg build it lands on stdout or stderr; parse both.
    const lines = (stdout + '\n' + stderr).split(/\r?\n/);
    const windows = [];
    let currentTime = null;
    for (const line of lines) {
        const t = line.match(/pts_time:([0-9.]+)/);
        if (t) {
            currentTime = parseFloat(t[1]);
            continue;
        }
        const r = line.match(/lavfi\.astats\.Overall\.RMS_level=(-?\d+(?:\.\d+)?|-?inf)/i);
        if (r && currentTime !== null) {
            const v = r[1].toLowerCase() === '-inf' ? -Infinity : parseFloat(r[1]);
            windows.push({ t: currentTime, rms_db: v });
        }
    }
    return windows;
});

ipcMain.handle('confirm-overwrite', async (_evt, file) => {
    const res = await dialog.showMessageBox(mainWindow, {
        type: 'warning',
        buttons: ['Cancel', 'Overwrite'],
        defaultId: 0,
        cancelId: 0,
        title: 'Overwrite original?',
        message: `This will replace the original file:\n${file}`,
        detail: 'The original audio will be replaced with the adjusted version. This cannot be undone.',
    });
    return res.response === 1;
});

ipcMain.handle('pick-save-target', async (_evt, suggestedName) => {
    const res = await dialog.showSaveDialog(mainWindow, {
        title: 'Save adjusted video as…',
        defaultPath: suggestedName,
        filters: [{ name: 'Video', extensions: ['mp4', 'mov', 'mkv'] }],
    });
    if (res.canceled || !res.filePath) return null;
    return res.filePath;
});

/**
 * Export: copy the video stream, re-encode audio with the volume filter.
 * For overwrite, write to a temp file first and atomically rename.
 */
function exportWithVolume({ input, output, gainDb, audioBitrate, audioCodec }, onProgress) {
    return new Promise((resolve, reject) => {
        // Re-encode audio: AAC is the safe, universal choice for mp4/mov. If the
        // container is mkv we still default to AAC which is compatible there.
        const codec = 'aac';
        const bitrate = audioBitrate && audioBitrate > 0 ? `${Math.round(audioBitrate / 1000)}k` : '192k';

        const args = [
            '-hide_banner',
            '-y',
            '-i', input,
            '-map', '0',
            '-c:v', 'copy',
            '-c:s', 'copy',
            '-c:a', codec,
            '-b:a', bitrate,
            '-af', `volume=${gainDb}dB`,
            output,
        ];

        const proc = spawn(ffmpegPath, args);
        let stderr = '';
        proc.stderr.on('data', (d) => {
            const s = d.toString();
            stderr += s;
            // Parse "time=HH:MM:SS.xx" for progress.
            const m = s.match(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/);
            if (m && onProgress) {
                const sec = parseInt(m[1], 10) * 3600 + parseInt(m[2], 10) * 60 + parseFloat(m[3]);
                onProgress(sec);
            }
        });
        proc.on('error', reject);
        proc.on('close', (code) => {
            if (code === 0) resolve();
            else reject(new Error(`ffmpeg exited ${code}\n${stderr.slice(-2000)}`));
        });
    });
}

ipcMain.handle('export', async (evt, opts) => {
    const { input, mode, gainDb } = opts; // mode: 'saveas' | 'overwrite'
    const probe = await ffprobeJson(input);
    const audio = (probe.streams || []).find((s) => s.codec_type === 'audio');
    const audioBitrate = audio && parseInt(audio.bit_rate, 10);

    let target;
    if (mode === 'saveas') {
        target = opts.output;
        if (!target) throw new Error('No output path provided');
    } else if (mode === 'overwrite') {
        const dir = path.dirname(input);
        const base = path.basename(input);
        target = path.join(dir, `.mp4shout-tmp-${Date.now()}-${base}`);
    } else {
        throw new Error(`Unknown export mode: ${mode}`);
    }

    const totalDuration = parseFloat(probe.format && probe.format.duration) || 0;
    const send = (sec) => {
        if (totalDuration > 0) {
            evt.sender.send('export-progress', Math.min(1, sec / totalDuration));
        }
    };

    try {
        await exportWithVolume(
            { input, output: target, gainDb, audioBitrate, audioCodec: audio && audio.codec_name },
            send
        );
    } catch (err) {
        if (mode === 'overwrite') {
            try { fs.unlinkSync(target); } catch (_) {}
        }
        throw err;
    }

    if (mode === 'overwrite') {
        // Atomic-ish replace.
        fs.renameSync(target, input);
        return input;
    }
    return target;
});
