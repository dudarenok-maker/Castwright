import { describe, it, expect } from 'vitest';
import { busySentence } from './busy-sentence.js';

describe('busySentence', () => {
  it("'restore-take' names the running job and what to do after it (OD7, #4324)", () => {
    expect(busySentence(['export'], 'restore-take')).toBe(
      'This book is busy (exporting). Wait for it to finish, then bring back the original take.',
    );
  });
});
