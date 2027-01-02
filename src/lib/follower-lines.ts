/* Plan 317 -- the answer's `followers`, as the sentences the page shows. */

import type { components } from './api-types';

export type VoiceFollowers = components['schemas']['VoiceFollowers'];
type Follower = components['schemas']['VoiceFollower'];

export interface FollowerLineOptions {
  /** The user chose "Only this book": that the others keep theirs is no news. */
  onlyThisBook?: boolean;
  /** Books whose failure the caller already reports itself. */
  reportedBookIds?: ReadonlySet<string>;
}

function where(rows: Follower[]): string {
  const books = [...new Map(rows.map((r) => [r.bookId, r.title])).values()];
  if (books.length <= 2 && books.every(Boolean)) return books.join(' and ');
  return books.length === 1 ? 'another book' : `${books.length} books`;
}

function perName(rows: Follower[], line: (name: string, books: string) => string): string[] {
  const names = [...new Set(rows.map((r) => r.name))];
  return names.map((name) => line(name, where(rows.filter((r) => r.name === name))));
}

export function followerLines(
  followers: VoiceFollowers | undefined,
  { onlyThisBook, reportedBookIds }: FollowerLineOptions = {},
): string[] {
  if (!followers) return [];
  const failed = followers.failed.filter((f) => !reportedBookIds?.has(f.bookId));
  const kept = [
    ...(onlyThisBook ? [] : followers.kept),
    ...failed.filter((f) => !f.canRetry),
  ];
  return [
    ...perName(followers.moved, (n, b) => `${n}'s voice also changed in ${b}.`),
    ...perName(kept, (n, b) => `${n} keeps the same voice in ${b}.`),
    ...perName(
      failed.filter((f) => f.canRetry),
      (n, b) => `${n}'s voice could not be changed in ${b}. Try again.`,
    ),
  ];
}
