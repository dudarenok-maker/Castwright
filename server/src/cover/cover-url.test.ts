import { describe, it, expect } from 'vitest';
import { coverImageUrlFor, coverVersion } from './cover-url.js';

describe('coverImageUrlFor', () => {
  it('appends an integer ?v= and encodes the book id', () => {
    expect(coverImageUrlFor('a b/c', { version: 1700000000000 })).toBe(
      '/api/books/a%20b%2Fc/cover?v=1700000000000',
    );
  });

  it('changes when version changes', () => {
    expect(coverImageUrlFor('b', { version: 1 })).not.toBe(coverImageUrlFor('b', { version: 2 }));
  });

  it('gives a legacy fetchedAt-only or uploadedAt-only cover a numeric v', () => {
    const iso = '2026-01-02T03:04:05.000Z';
    const want = `/api/books/b/cover?v=${Date.parse(iso)}`;
    expect(coverImageUrlFor('b', { fetchedAt: iso })).toBe(want);
    expect(coverImageUrlFor('b', { uploadedAt: iso })).toBe(want);
  });

  it('falls back to 0 with no usable timestamp', () => {
    expect(coverVersion(undefined)).toBe(0);
    expect(coverVersion({})).toBe(0);
    expect(coverVersion({ fetchedAt: 'then' })).toBe(0);
  });
});
