/* Real-ffmpeg round trip for the AAC-M4A encode (#5593). A chapter-length M4A
   written to a non-seekable pipe came out with unpatched (zero) box sizes, so a
   decode returned almost nothing and a re-record splice replaced the whole
   chapter with the re-recorded run. A few seconds of audio does NOT reproduce
   it (the box still fits the muxer's write buffer), hence the long case. Skips
   when ffmpeg is missing, mirroring `mp3.test.ts`. */

import { spawnSync } from 'node:child_process';
import { describe, it, expect } from 'vitest';
import { decodeAudioToPcm, encodePcmToAudio } from './mp3.js';

const ffmpegPresent = (() => {
  try {
    return spawnSync('ffmpeg', ['-version'], { stdio: 'ignore', windowsHide: true }).status === 0;
  } catch {
    return false;
  }
})();

const SAMPLE_RATE = 24_000;
const AAC_FRAME_SAMPLES = 1024;

function sine(seconds: number): Buffer {
  const samples = SAMPLE_RATE * seconds;
  const pcm = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    pcm.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 220 * i) / SAMPLE_RATE) * 8000), i * 2);
  }
  return pcm;
}

/* Everything ffmpeg complains about while decoding the encoded bytes. */
function decodeComplaints(encoded: Buffer): string {
  const r = spawnSync('ffmpeg', ['-v', 'error', '-i', 'pipe:0', '-f', 'null', '-'], {
    input: encoded,
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  });
  return r.stderr.toString('utf8').slice(0, 400);
}

(ffmpegPresent ? describe : describe.skip)('aac-m4a encode/decode round trip (real ffmpeg)', () => {
  it.each([
    ['a short clip', 3],
    ['a chapter-length take', 300],
  ])(
    '%s decodes back to its full length with a clean bitstream',
    async (_label, seconds) => {
      const pcm = sine(seconds);
      const encoded = await encodePcmToAudio(pcm, SAMPLE_RATE, { format: 'aac-m4a' });

      expect(decodeComplaints(encoded)).toBe('');
      const decoded = await decodeAudioToPcm(encoded, SAMPLE_RATE);
      expect(Math.abs(decoded.length - pcm.length) / 2).toBeLessThanOrEqual(AAC_FRAME_SAMPLES);
    },
    120_000,
  );
});
