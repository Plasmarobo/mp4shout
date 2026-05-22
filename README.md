# mp4shout

Tiny Electron app for shifting the overall volume of a video file.

## Features
- Embedded video player; scrub freely and the audio reflects the current slider in real time (WebAudio `GainNode`).
- Volume slider in dB (−30 to +30) with a Reset button.
- Three loudness-sampling previews: quietest non-silent 3 s, median ("average") 3 s, and loudest 3 s.
- **Save as…** writes a new file with the video stream copied (no quality loss) and the audio re-encoded at the original bitrate with the volume change baked in.
- **Overwrite original** does the same, with a confirmation, writing to a temp file and atomically replacing the original.

`ffmpeg` and `ffprobe` are bundled via `ffmpeg-static` / `ffprobe-static` — no system install required.

## Install & run
```powershell
npm install
npm start
```

## How loudness sampling works
The app runs ffmpeg once over the audio with `astats` in one-second windows and reads `Overall.RMS_level` for each window. From the resulting series it picks:
- **Loudest** — window with the highest RMS dB.
- **Quietest** — window with the lowest RMS dB above −60 dB (so pure silence is ignored).
- **Average** — window whose RMS dB is closest to the median.

## Export notes
- Video stream is copied (`-c:v copy`), so video quality is identical to the source.
- Audio is re-encoded with AAC at the source's bitrate (or 192 kbps if the source bitrate is unknown). Re-encoding is unavoidable when applying a volume filter; AAC at source bitrate is effectively transparent for typical content.
- Subtitles are copied through (`-c:s copy`) and all streams are mapped (`-map 0`).
