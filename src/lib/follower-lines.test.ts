import { describe, expect, it } from 'vitest';
import { followerLines } from './follower-lines';

const wren = (n: number, title = `Book ${['One', 'Two', 'Three', 'Four', 'Five', 'Six'][n - 1]}`) => ({
  bookId: `b${n}`,
  title,
  characterId: 'wren',
  name: 'Wren',
});
const none = { moved: [], kept: [], failed: [] };

describe('followerLines', () => {
  it('says whose voice also changed', () => {
    expect(followerLines({ ...none, moved: [wren(3)] })).toEqual([
      "Wren's voice also changed in Book Three.",
    ]);
  });

  it('says who keeps the same voice', () => {
    expect(followerLines({ ...none, kept: [wren(3)] })).toEqual([
      'Wren keeps the same voice in Book Three.',
    ]);
  });

  it('offers a second try for a failed one that can work', () => {
    expect(followerLines({ ...none, failed: [{ ...wren(3), canRetry: true }] })).toEqual([
      "Wren's voice could not be changed in Book Three. Try again.",
    ]);
  });

  it('says a failed one without a second try keeps the same voice', () => {
    expect(followerLines({ ...none, failed: [{ ...wren(3), canRetry: false }] })).toEqual([
      'Wren keeps the same voice in Book Three.',
    ]);
  });

  it('names two books and counts more than two', () => {
    expect(followerLines({ ...none, moved: [wren(2), wren(3)] })).toEqual([
      "Wren's voice also changed in Book Two and Book Three.",
    ]);
    expect(followerLines({ ...none, moved: [1, 2, 3, 4, 5].map((n) => wren(n)) })).toEqual([
      "Wren's voice also changed in 5 books.",
    ]);
  });

  it("uses each follower's own name", () => {
    const pip = { ...wren(2), characterId: 'pip', name: 'Pip' };
    expect(followerLines({ ...none, moved: [pip, wren(3)] })).toEqual([
      "Pip's voice also changed in Book Two.",
      "Wren's voice also changed in Book Three.",
    ]);
  });

  it('does not invent a title for a book that could not be read', () => {
    expect(followerLines({ ...none, failed: [{ ...wren(3, ''), canRetry: true }] })).toEqual([
      "Wren's voice could not be changed in another book. Try again.",
    ]);
    expect(followerLines({ ...none, moved: [wren(2, ''), wren(3)] })).toEqual([
      "Wren's voice also changed in 2 books.",
    ]);
  });

  it('leaves out who was kept by "Only this book"', () => {
    expect(followerLines({ ...none, kept: [wren(3)] }, { onlyThisBook: true })).toEqual([]);
  });

  it('leaves out a failure in a book the caller already reports', () => {
    const failed = [{ ...wren(3), canRetry: true }];
    expect(followerLines({ ...none, failed }, { reportedBookIds: new Set(['b3']) })).toEqual([]);
  });

  it('says nothing for an empty or missing answer', () => {
    expect(followerLines(none)).toEqual([]);
    expect(followerLines(undefined)).toEqual([]);
  });
});
