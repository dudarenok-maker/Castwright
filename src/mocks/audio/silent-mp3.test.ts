import { describe, it, expect } from 'vitest';
import { decodeSilentMp3Sec } from './silent-mp3.test-util';
import { buildSilentMp3, silentMp3DecodedSec, silentMp3FrameCount } from './silent-mp3';

describe('buildSilentMp3 (#5964)', () => {
  it.each([1, 198, 600, 2400])(
    'encodes at least %i s of audio, without a large overshoot',
    (sec) => {
      const decoded = decodeSilentMp3Sec(buildSilentMp3(sec));
      expect(decoded).toBeGreaterThanOrEqual(sec);
      expect(decoded).toBeLessThan(sec * 1.01 + 0.1);
      expect(decoded).toBeCloseTo(silentMp3DecodedSec(sec), 6);
    },
  );

  /* A chapter hydrated without a duration reaches the mock as '00:00' => 0 s.
     Chromium refuses a 1-frame MP3 (DEMUXER_ERROR_COULD_NOT_OPEN); 2+ frames
     open, so the floor is 1 s (~39 frames), matching the old 1 s stub. */
  it.each([0, -5, NaN, Infinity, -Infinity])(
    'floors a non-positive or non-finite duration (%s) at a file Chromium opens',
    (sec) => {
      expect(silentMp3FrameCount(sec)).toBeGreaterThanOrEqual(39);
      expect(buildSilentMp3(sec).length).toBe(silentMp3FrameCount(sec) * 26);
      expect(decodeSilentMp3Sec(buildSilentMp3(sec))).toBeGreaterThanOrEqual(1);
    },
  );

  it('keeps a 40-minute file around 2.4 MB (flat 8 kbps)', () => {
    const bytes = buildSilentMp3(2400);
    expect(bytes.length).toBe(silentMp3FrameCount(2400) * 26);
    expect(bytes.length).toBeLessThan(2.5 * 1024 * 1024);
  });
});
