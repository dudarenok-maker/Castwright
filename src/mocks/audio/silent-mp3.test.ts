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

  it('keeps a 40-minute file around 2.4 MB (flat 8 kbps)', () => {
    const bytes = buildSilentMp3(2400);
    expect(bytes.length).toBe(silentMp3FrameCount(2400) * 26);
    expect(bytes.length).toBeLessThan(2.5 * 1024 * 1024);
  });
});
