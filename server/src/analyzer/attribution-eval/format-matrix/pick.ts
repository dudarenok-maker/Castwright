/* Picking passages for the stage-2 format test, shared by the samplers. */

import { seeded } from './score.js';

export const dialogueTag = (share: number) =>
  share > 0.5 ? 'over 50%' : share < 0.2 ? 'under 20%' : 'between';

export interface Candidate {
  bookId: string;
  /** The chapter or book that `start` and `end` count in. */
  unit: string;
  start: number;
  end: number;
  long: boolean;
  /** What the picks are spread over. */
  bucket: string;
}

export interface BookPool<T extends Candidate = Candidate> {
  bookId: string;
  quota: number;
  longQuota: number;
  candidates: T[];
}

/** One passage from each book in turn until every quota is met: the long ones
    first, each from the bucket with the fewest picks so far, by chance within it. */
export function pickPassages<T extends Candidate>(books: BookPool<T>[], seed: number): T[] {
  const random = seeded(seed);
  const picked: T[] = [];
  const inBucket = new Map<string, number>();
  const rounds = Math.max(...books.map((b) => b.quota));
  for (let round = 0; round < rounds; round++) {
    for (const book of books) {
      if (round >= book.quota) continue;
      const mine = picked.filter((p) => p.bookId === book.bookId);
      const long = mine.filter((p) => p.long).length < book.longQuota;
      const open = book.candidates.filter(
        (c) =>
          c.long === long &&
          !mine.some((p) => p.unit === c.unit && c.start < p.end && p.start < c.end),
      );
      if (!open.length) throw new Error(`${book.bookId} has too few passages for its quota`);
      const least = Math.min(...open.map((c) => inBucket.get(c.bucket) ?? 0));
      const best = open.filter((c) => (inBucket.get(c.bucket) ?? 0) === least);
      const choice = best[Math.floor(random() * best.length)];
      inBucket.set(choice.bucket, least + 1);
      picked.push(choice);
    }
  }
  return picked;
}
