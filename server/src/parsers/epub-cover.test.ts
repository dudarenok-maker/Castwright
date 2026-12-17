import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { ZipFile } from 'yazl';
import { reencodeToJpeg } from '../cover/reencode.js';
import { extractEpubCover } from './epub-cover.js';

vi.mock('../cover/reencode.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../cover/reencode.js')>();
  return { ...real, reencodeToJpeg: vi.fn(real.reencodeToJpeg) };
});

const dir = join(dirname(fileURLToPath(import.meta.url)), '__fixtures__', 'covers');
const fixture = (name: string) => readFileSync(join(dir, `${name}.epub`));

/* Braces matter: a function returned from beforeEach runs as its teardown. */
beforeEach(() => {
  vi.mocked(reencodeToJpeg).mockClear();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('extractEpubCover', () => {
  it.each([
    ['epub3 properties="cover-image"', 'epub3-cover-image'],
    ['epub2 meta naming a manifest id', 'epub2-meta-id'],
    ['epub2 meta naming an href', 'epub2-meta-href'],
    ['guide reference, first <img>', 'guide-img'],
    ['guide reference, first svg <image>', 'guide-svg-image'],
    ['an opf:-prefixed OPF', 'opf-prefixed'],
    ['a cover labelled image/jpg', 'epub3-jpg-label'],
    ['a cover labelled image/pjpeg', 'epub3-pjpeg-label'],
    ['a guide cover labelled image/jpg', 'guide-jpg-label'],
  ])('returns a decodable JPEG for %s', async (_label, name) => {
    const out = await extractEpubCover(fixture(name));
    expect(out).not.toBeNull();
    const meta = await sharp(out as Buffer).metadata();
    expect([meta.format, meta.width, meta.height]).toEqual(['jpeg', 40, 60]);
  });

  it('returns null when the book has no cover', async () => {
    expect(await extractEpubCover(fixture('no-cover'))).toBeNull();
  });

  it('returns null for bytes that are not a zip, and for a truncated zip', async () => {
    expect(await extractEpubCover(Buffer.from('not a zip at all'))).toBeNull();
    const whole = fixture('epub3-cover-image');
    expect(await extractEpubCover(whole.subarray(0, whole.length >> 1))).toBeNull();
  });

  it('drops an entry over MAX_COVER_BYTES without decoding it', async () => {
    expect(await extractEpubCover(fixture('oversize'))).toBeNull();
    expect(reencodeToJpeg).not.toHaveBeenCalled();
  });

  it('refuses an image/svg+xml cover', async () => {
    expect(await extractEpubCover(fixture('svg-cover'))).toBeNull();
    expect(reencodeToJpeg).not.toHaveBeenCalled();
  });

  it('refuses SVG bytes that the manifest labels image/jpeg', async () => {
    expect(await extractEpubCover(fixture('svg-mislabelled'))).toBeNull();
    expect(reencodeToJpeg).not.toHaveBeenCalled();
  });

  /* The tag scan is synchronous, so the 10 s race cannot interrupt it. */
  it('scans a long unclosed tag in linear time', async () => {
    const zip = new ZipFile();
    zip.addBuffer(Buffer.from(`<${'a'.repeat(40_000)}`), 'META-INF/container.xml');
    zip.end();
    const chunks: Buffer[] = [];
    for await (const chunk of zip.outputStream) chunks.push(chunk as Buffer);
    const started = performance.now();
    expect(await extractEpubCover(Buffer.concat(chunks))).toBeNull();
    expect(performance.now() - started).toBeLessThan(2_000);
  }, 30_000);

  it('gives up after 10 seconds', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.mocked(reencodeToJpeg).mockImplementationOnce(() => new Promise<Buffer>(() => {}));
    let settled: { value: Buffer | null } | undefined;
    void extractEpubCover(fixture('epub3-cover-image')).then((value) => {
      settled = { value };
    });
    await vi.waitFor(() => expect(reencodeToJpeg).toHaveBeenCalled(), { interval: 5 });
    expect(settled).toBeUndefined();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(settled).toEqual({ value: null });
  });
});
