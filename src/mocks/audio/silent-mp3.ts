/* Mock-mode silent audio of an arbitrary length (#5964). The bundled
   stub-a/stub-b MP3s are ~1 s, so a chapter whose mocked `durationSec` runs to
   minutes can't be seeked to its issues (the mini-player auto-seeks to the
   first issue on loadedmetadata and the element errors). MP3 frames are
   self-contained, so N copies of one silent frame form a valid file with no
   committed long binary.

   Frame: MPEG-2 Layer III, 22.05 kHz, 8 kbps (the lowest bitrate), mono —
   26 bytes / 576 samples. An all-zero payload decodes to silence. Size is a
   flat ~1 KB per second (a 40-minute chapter is ~2.4 MB); the sample count
   per frame is 576 so the decoded length runs ~0.47 % over the byte-estimated
   length, and the frame count is chosen so both are >= the requested length. */
const FRAME_BYTES = 26;
const FRAME_SEC = 576 / 22050;
/* Header: sync + MPEG-2 / Layer III / no CRC, 8 kbps, 22.05 kHz, mono. */
const FRAME_HEADER = [0xff, 0xf3, 0x10, 0xc0];

/* Chromium refuses a 1-frame MP3 (DEMUXER_ERROR_COULD_NOT_OPEN); 2+ frames
   open. A chapter hydrated without a duration reaches the mock as '00:00', so
   a non-positive or non-finite request is floored at 1 s (~39 frames) — the
   length of the bundled stub it replaces. */
const MIN_SEC = 1;
function clampSec(durationSec: number): number {
  return Number.isFinite(durationSec) && durationSec > MIN_SEC ? durationSec : MIN_SEC;
}

/** Frames needed so both the decoded length and the file-size/bitrate
 *  estimate (1000 bytes per second at 8 kbps) cover `durationSec`. */
export function silentMp3FrameCount(durationSec: number): number {
  return Math.ceil((clampSec(durationSec) * 1000) / FRAME_BYTES);
}

/** Decoded length in seconds of `buildSilentMp3(durationSec)`. */
export function silentMp3DecodedSec(durationSec: number): number {
  return silentMp3FrameCount(durationSec) * FRAME_SEC;
}

export function buildSilentMp3(durationSec: number): Uint8Array<ArrayBuffer> {
  const frames = silentMp3FrameCount(durationSec);
  const out = new Uint8Array(frames * FRAME_BYTES);
  for (let i = 0; i < frames; i++) out.set(FRAME_HEADER, i * FRAME_BYTES);
  return out;
}

const urlCache = new Map<number, string>();

/** Object URL for silent audio covering `durationSec`, cached per whole
 *  second. Returns null where Blob object URLs are unavailable (jsdom). */
export function silentMp3Url(durationSec: number): string | null {
  if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return null;
  const key = Math.ceil(clampSec(durationSec));
  let url = urlCache.get(key);
  if (!url) {
    url = URL.createObjectURL(new Blob([buildSilentMp3(key)], { type: 'audio/mpeg' }));
    urlCache.set(key, url);
  }
  return url;
}
