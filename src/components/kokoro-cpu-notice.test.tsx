import { describe, it, expect } from 'vitest';
import { KOKORO_CPU_SENTENCE } from './kokoro-cpu-notice';

describe('KOKORO_CPU_SENTENCE (#6170)', () => {
  it('says that this type of processor has no GPU support', () => {
    expect(KOKORO_CPU_SENTENCE['no-build']).toBe(
      'Kokoro runs on the CPU on this machine, which is slower. Its GPU support is not available for this type of processor. Your other voice engines still use the graphics card.',
    );
  });

  it('says that Kokoro could not use the graphics card (#6319)', () => {
    expect(KOKORO_CPU_SENTENCE['not-working']).toBe(
      'Kokoro runs on the CPU, which is slower, because it could not use the graphics card. The server log has the details.',
    );
  });

  it('says that the GPU support is not installed', () => {
    expect(KOKORO_CPU_SENTENCE['not-installed']).toBe(
      'Kokoro runs on the CPU for now, which is slower, because its GPU support is not installed. Your other voice engines still use the graphics card.',
    );
  });
});
