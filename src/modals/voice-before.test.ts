import { beforeEach, describe, expect, it } from 'vitest';
import { _resetVoiceBeforeForTests, noteSeriesSaved, noteVoiceChange, voiceBeforeOf, voiceKey } from './voice-before';

/* The drawer's side is in profile-drawer.test.tsx, "the voice the series is still on". */
const key = voiceKey('book-1', { id: 'wren' });
const a = { name: 'qwen-a', voice: { voiceUuid: 'a' } };
const reopened = (name: string) => ({ name, voice: { voiceUuid: 'opened' } });
const slot = (name: string, libraryUuid?: string) => ({ overrideTtsVoices: { qwen: { name, libraryUuid } } });

beforeEach(() => _resetVoiceBeforeForTests());

describe('a change made while a Save was running (#6609)', () => {
  it.each([
    ['a designed voice', 'qwen-b', { voiceUuid: 'b', ...slot('qwen-b') }, { voiceUuid: 'b' }],
    ['a My voice', 'qwen-lib', { voiceUuid: 'x', ...slot('qwen-lib', 'lib') }, { voiceUuid: 'x', libraryUuid: 'lib' }],
    ['a design over a My voice', 'qwen-b', { voiceUuid: 'b', ...slot('qwen-b', 'lib') }, { voiceUuid: 'b' }],
  ])('starts from the saved voice: %s', (_label, name, saved, before) => {
    noteVoiceChange(key, a, name);
    noteVoiceChange(key, reopened(name), 'qwen-c');
    noteSeriesSaved(key, name, saved);
    expect(voiceBeforeOf(key, reopened('qwen-c'))).toEqual(before);
  });

  it('the answer to an older Save does not drop what was noted since on another voice', () => {
    noteVoiceChange(key, a, 'qwen-b');
    noteVoiceChange(key, { name: 'qwen-third', voice: { voiceUuid: 'third' } }, 'qwen-c');
    noteSeriesSaved(key, 'qwen-b', { voiceUuid: 'b' });
    expect(voiceBeforeOf(key, reopened('qwen-c'))).toEqual({ voiceUuid: 'third' });
  });
});
