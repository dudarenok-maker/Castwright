/* #4013 (plan 302) — the bounded preview cache and candidate map on a staged
   import. */

import { describe, expect, it } from 'vitest';
import type { StagedImport } from '../store/import-staging.js';
import {
  designedInputFromFields,
  getPreview,
  mergeCandidates,
  putPreview,
  type StagedCoverCandidate,
} from './staging-previews.js';

const entry = (embeddedCover?: Buffer) => ({ tempId: 't', embeddedCover }) as StagedImport;
const bytes = (s: string) => Buffer.from(s);
const candidate = (n: number): StagedCoverCandidate => ({
  id: `openlibrary:${n}`,
  source: 'openlibrary',
  coverUrl: `https://covers.invalid/${n}.jpg`,
});

describe('preview cache', () => {
  it('evicts the least recently used candidate at the 9th, never embedded or upload', () => {
    const e = entry();
    putPreview(e, 'embedded', bytes('embedded'));
    putPreview(e, 'upload', bytes('upload'));
    for (let n = 1; n <= 9; n++) putPreview(e, `candidate:openlibrary:${n}`, bytes(String(n)));

    expect(getPreview(e, 'embedded')).toEqual(bytes('embedded'));
    expect(getPreview(e, 'upload')).toEqual(bytes('upload'));
    expect(getPreview(e, 'candidate:openlibrary:1')).toBeUndefined();
    for (let n = 2; n <= 9; n++) {
      expect(getPreview(e, `candidate:openlibrary:${n}`)).toEqual(bytes(String(n)));
    }
  });

  it('a re-read refreshes recency', () => {
    const e = entry();
    for (let n = 1; n <= 8; n++) putPreview(e, `candidate:openlibrary:${n}`, bytes(String(n)));
    getPreview(e, 'candidate:openlibrary:1');
    putPreview(e, 'candidate:openlibrary:9', bytes('9'));

    expect(getPreview(e, 'candidate:openlibrary:1')).toEqual(bytes('1'));
    expect(getPreview(e, 'candidate:openlibrary:2')).toBeUndefined();
  });

  it('serves the staged embedded cover under the embedded key', () => {
    expect(getPreview(entry(bytes('art')), 'embedded')).toEqual(bytes('art'));
    expect(getPreview(entry(), 'embedded')).toBeUndefined();
  });
});

describe('candidate map', () => {
  it('merges by id and drops the oldest past 48', () => {
    const e = entry();
    mergeCandidates(
      e,
      Array.from({ length: 48 }, (_, i) => candidate(i)),
    );
    mergeCandidates(e, [candidate(0), candidate(48)]);

    expect(e.coverCandidates?.size).toBe(48);
    expect(e.coverCandidates?.has('openlibrary:0')).toBe(true);
    expect(e.coverCandidates?.has('openlibrary:1')).toBe(false);
    expect(e.coverCandidates?.has('openlibrary:48')).toBe(true);
  });
});

describe('designedInputFromFields', () => {
  const fields = {
    title: 'T',
    author: 'A',
    series: 'Saga',
    seriesPosition: 2,
    isStandalone: false,
    language: 'en',
  };
  const gradient: [string, string] = ['#000000', '#ffffff'];

  it('keeps a real series', () => {
    expect(designedInputFromFields(fields, gradient)).toMatchObject({
      series: 'Saga',
      seriesPosition: 2,
      gradient,
    });
  });

  it.each([
    ['isStandalone', { isStandalone: true }],
    ['the Standalones sentinel', { series: 'Standalones' }],
    ['an empty series', { series: '' }],
  ])('draws no series for %s', (_name, override) => {
    expect(designedInputFromFields({ ...fields, ...override }, gradient)).toMatchObject({
      series: null,
      seriesPosition: null,
    });
  });
});
