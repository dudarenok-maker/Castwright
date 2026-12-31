/* Locks the STATUS_UI contract — every LibraryBookStatus maps to a
   coloured pill with a non-empty label and an icon. The grid and
   table both render off this map, so a missing key would render an
   empty pill instead of failing the type check. */

import { describe, expect, it } from 'vitest';
import type { LibraryBook, LibraryBookStatus } from '../../lib/types';
import { STATUS_UI, cannotOpenNote, deleteAlsoLoses, libraryRowKey } from './library-status-ui';

const ALL_STATUSES: LibraryBookStatus[] = [
  'not_analysed',
  'analysing',
  'cast_pending',
  'voices_pending',
  'generating',
  'complete',
  'unreadable',
  'orphaned',
];

describe('STATUS_UI', () => {
  it('covers every LibraryBookStatus key', () => {
    for (const status of ALL_STATUSES) {
      expect(STATUS_UI[status]).toBeDefined();
    }
  });

  it.each(ALL_STATUSES)('"%s" carries a non-empty label and an icon', (status) => {
    const meta = STATUS_UI[status];
    expect(meta.label.length).toBeGreaterThan(0);
    expect(meta.icon).toBeTruthy();
    expect(meta.color).toMatch(/^(library|warning|peach|success|danger)$/);
  });

  it('routes failure statuses to the danger colour', () => {
    expect(STATUS_UI.unreadable.color).toBe('danger');
    expect(STATUS_UI.orphaned.color).toBe('danger');
  });

  it('routes complete to success and generating to peach', () => {
    expect(STATUS_UI.complete.color).toBe('success');
    expect(STATUS_UI.generating.color).toBe('peach');
  });
});

/* #7017 */
describe('a row whose id came from its folder', () => {
  const row = (over: Partial<LibraryBook>) =>
    ({ bookId: 'b1', author: 'A', series: 'S', title: 'T', idFromFolder: true, status: 'unreadable', ...over }) as LibraryBook;

  it('a book that cannot be read is not called damaged, and the note does not say to delete it', () => {
    for (const status of ALL_STATUSES.filter((s) => s !== 'not_analysed')) {
      expect(cannotOpenNote(row({ status }))).not.toMatch(/damaged|delete/i);
    }
  });

  it('only a book that could not be read is told to reload', () => {
    for (const status of ALL_STATUSES) {
      const note = cannotOpenNote(row({ status }));
      if (status === 'unreadable') expect(note).toMatch(/right now.*Reload/);
      else expect(note).not.toMatch(/right now|reload/i);
    }
  });

  it('a folder without book details is "Not set up", not ready for anything', () => {
    expect(STATUS_UI.not_analysed.label).toBe('Not set up');
  });

  it('an ordinary book has neither text', () => {
    expect(cannotOpenNote(row({ idFromFolder: false }))).toBeNull();
    expect(deleteAlsoLoses(row({ idFromFolder: false }))).toBeNull();
  });

  it('two rows that differ only in their folder have different keys', () => {
    expect(libraryRowKey(row({ folder: 'A/S/T' }))).not.toBe(libraryRowKey(row({ folder: 'A/S/T!' })));
  });
});
