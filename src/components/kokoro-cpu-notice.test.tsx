import { describe, it, expect } from 'vitest';
import { KOKORO_CPU_SENTENCE } from './kokoro-cpu-notice';

describe('KOKORO_CPU_SENTENCE (#6170)', () => {
  it('says that ARM processors have no GPU support yet', () => {
    expect(KOKORO_CPU_SENTENCE['no-build']).toBe(
      'Kokoro runs on the CPU on this machine, which is slower. Its GPU support is not available for ARM processors yet. Your other voice engines still use the graphics card.',
    );
  });

  it('says that the GPU support is not installed', () => {
    expect(KOKORO_CPU_SENTENCE['not-installed']).toBe(
      'Kokoro runs on the CPU for now, which is slower, because its GPU support is not installed. Your other voice engines still use the graphics card.',
    );
  });
});
