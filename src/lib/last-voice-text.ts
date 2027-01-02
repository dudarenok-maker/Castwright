/* Plan 317 part 5 -- the question about a designed voice losing its last character, in one place. */

import type { components } from './api-types';

export type LastVoice = components['schemas']['LastVoice'];

export function lastVoiceQuestion({ books, unreadable }: LastVoice): string {
  const first = unreadable
    ? 'Castwright could not read every book, so another character may use this voice.'
    : 'No other character uses this voice.';
  return `${first} This changes ${books} ${books === 1 ? 'book' : 'books'}. Change it anyway?`;
}
