// #5617: an unreadable MOBI/AZW3 is refused as an unusable file (415), not a generic 500.
// Does NOT mock @lingo-reader/mobi-parser: the failures here come from the real library.
// (mobi.test.ts mocks the library and covers the fs-error exemption.)

import { describe, expect, it, vi } from 'vitest';
import { buildMinimalMobi } from '../test-utils/minimal-mobi.js';
import { UnusableMediaError } from './errors.js';
import { DrmProtectedError, parseMobi } from './mobi.js';
import { parseManuscript } from './index.js';

const MESSAGE = 'This MOBI/AZW3 file could not be read: the file appears to be malformed.';
const opts = (fileName: string) => ({ fileName, extractorVersion: 3 });
const VALID_HTML = '<html><body><p>Alpha.</p></body></html>';

async function rejection(p: Promise<unknown>): Promise<Error> {
  try {
    await p;
  } catch (e) {
    return e as Error;
  }
  throw new Error('expected rejection');
}

describe('parseMobi on unreadable bytes (#5617)', () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);

  it('refuses the reported all-zero file (1,043,974 bytes) as unusable, not DRM', async () => {
    const err = await rejection(parseMobi(Buffer.alloc(1_043_974), opts('Mietro 2033 Pitier.mobi')));
    expect(err).toBeInstanceOf(UnusableMediaError);
    expect(err).not.toBeInstanceOf(DrmProtectedError);
    expect(err.message).toBe(MESSAGE);
    expect(err.message).not.toContain('DataView');
    expect(err.message.replace('MOBI/AZW3', '')).not.toMatch(/[\\/]/);
  });

  it('refuses the same bytes on the KF8 (.azw3) branch', async () => {
    const err = await rejection(parseMobi(Buffer.alloc(1_043_974), opts('x.azw3')));
    expect(err).toBeInstanceOf(UnusableMediaError);
    expect(err).not.toBeInstanceOf(DrmProtectedError);
    expect(err.message).toBe(MESSAGE);
  });

  it.each([
    ['empty', Buffer.alloc(0)],
    ['100 zero bytes', Buffer.alloc(100)],
    ['truncated valid MOBI (#5513 input)', buildMinimalMobi(VALID_HTML).subarray(0, 80)],
  ])('refuses %s as unusable', async (_name, buf) => {
    const err = await rejection(parseMobi(buf, opts('x.mobi')));
    expect(err).toBeInstanceOf(UnusableMediaError);
    expect(err.message).toBe(MESSAGE);
  });

  it('control: a valid minimal MOBI still parses', async () => {
    const out = await parseMobi(buildMinimalMobi(VALID_HTML), opts('x.mobi'));
    expect(out.chapters[0].body).toContain('Alpha.');
  });

  it('keeps the typed error through the worker thread', async () => {
    const err = await rejection(
      parseManuscript({ buffer: Buffer.alloc(1_043_974), fileName: 'x.mobi', extractorVersion: 3 }),
    );
    expect(err).toBeInstanceOf(UnusableMediaError);
    expect(err.message).toBe(MESSAGE);
  });
});
