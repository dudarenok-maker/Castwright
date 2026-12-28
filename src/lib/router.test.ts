// Pairs with docs/features/archive/01-hash-router.md

import { describe, expect, it } from 'vitest';
import { stageToHash, stageEqual, helpHrefForFailureCode } from './router';
import type { Stage } from './types';
import { parseChapterParam } from './chapter-param';

describe('stageToHash', () => {
  it('null/undefined → root', () => {
    expect(stageToHash(null)).toBe('#/');
    expect(stageToHash(undefined)).toBe('#/');
  });

  it('books → #/', () => {
    expect(stageToHash({ kind: 'books' })).toBe('#/');
  });

  it('upload → #/new', () => {
    expect(stageToHash({ kind: 'upload' })).toBe('#/new');
  });

  it('voices → #/voices', () => {
    expect(stageToHash({ kind: 'voices' })).toBe('#/voices');
  });

  it('changelog → #/log', () => {
    expect(stageToHash({ kind: 'changelog' })).toBe('#/log');
  });

  it('model-manager → #/models (fs-23)', () => {
    expect(stageToHash({ kind: 'model-manager' })).toBe('#/models');
  });

  it('model-manager with an endpoint field → #/models?endpoint=&field= (#3084 P34)', () => {
    expect(stageToHash({ kind: 'model-manager', endpointId: 'lab', endpointField: 'contextTokens' })).toBe('#/models?endpoint=lab&field=contextTokens');
    expect(stageToHash({ kind: 'model-manager', endpointId: 'my box' })).toBe('#/models?endpoint=my+box');
    expect(stageToHash({ kind: 'model-manager' })).toBe('#/models');
  });

  it('about → #/about', () => {
    expect(stageToHash({ kind: 'about' })).toBe('#/about');
  });

  it('stats → #/stats (fs-16)', () => {
    expect(stageToHash({ kind: 'stats' })).toBe('#/stats');
  });

  it('maps the setup stage to #/setup', () => {
    expect(stageToHash({ kind: 'setup' })).toBe('#/setup');
  });

  it('analysing with bookId → #/books/:id/analysing', () => {
    expect(stageToHash({ kind: 'analysing', bookId: 'ns', manuscriptId: null })).toBe(
      '#/books/ns/analysing',
    );
  });

  it('analysing without bookId falls back to #/new', () => {
    expect(stageToHash({ kind: 'analysing', bookId: undefined, manuscriptId: null })).toBe('#/new');
  });

  it('confirm without openProfileId → #/books/:id/confirm', () => {
    expect(stageToHash({ kind: 'confirm', bookId: 'ns', openProfileId: null })).toBe(
      '#/books/ns/confirm',
    );
  });

  it('confirm with openProfileId → #/books/:id/confirm?profile=', () => {
    expect(stageToHash({ kind: 'confirm', bookId: 'ns', openProfileId: 'halloran' })).toBe(
      '#/books/ns/confirm?profile=halloran',
    );
  });

  it('ready with no chapter named omits chapter query param', () => {
    const stage: Stage = {
      kind: 'ready',
      bookId: 'ns',
      view: 'manuscript',
      currentChapterId: null,
      openProfileId: null,
    };
    expect(stageToHash(stage)).toBe('#/books/ns/manuscript');
  });

  it('ready with non-default chapter includes chapter query param', () => {
    const stage: Stage = {
      kind: 'ready',
      bookId: 'ns',
      view: 'cast',
      currentChapterId: 5,
      openProfileId: null,
    };
    expect(stageToHash(stage)).toBe('#/books/ns/cast?chapter=5');
  });

  it('ready with openProfileId includes profile query param', () => {
    const stage: Stage = {
      kind: 'ready',
      bookId: 'ns',
      view: 'cast',
      currentChapterId: null,
      openProfileId: 'halloran',
    };
    expect(stageToHash(stage)).toBe('#/books/ns/cast?profile=halloran');
  });

  it('ready with both chapter and profile combines query params', () => {
    const stage: Stage = {
      kind: 'ready',
      bookId: 'ns',
      view: 'generate',
      currentChapterId: 7,
      openProfileId: 'eliza',
    };
    expect(stageToHash(stage)).toBe('#/books/ns/generate?chapter=7&profile=eliza');
  });

  describe('ready chapter in the hash (#6488)', () => {
    const mk = (currentChapterId: number | null, openProfileId: string | null = null): Stage => ({
      kind: 'ready',
      bookId: 'ns',
      view: 'generate',
      currentChapterId,
      openProfileId,
    });

    it.each([
      [null, '#/books/ns/generate'],
      [3, '#/books/ns/generate?chapter=3'],
      [5, '#/books/ns/generate?chapter=5'],
    ])('chapter %s round-trips as %s', (id, hash) => {
      expect(stageToHash(mk(id))).toBe(hash);
      const query = new URLSearchParams(hash.split('?')[1] ?? '');
      expect(parseChapterParam(query.get('chapter'))).toBe(id);
    });

    it('chapter 3 with a profile pins chapter-before-profile order', () => {
      expect(stageToHash(mk(3, 'halloran'))).toBe('#/books/ns/generate?chapter=3&profile=halloran');
    });

    it('stageEqual compares the chapter plainly, null and 3 differing', () => {
      expect(stageEqual(mk(null), mk(3))).toBe(false);
      expect(stageEqual(mk(null), mk(null))).toBe(true);
      expect(stageEqual(mk(3), mk(3))).toBe(true);
    });
  });
});

describe('stageEqual', () => {
  it('model-manager stages differ by endpoint and field (#3084 P34)', () => {
    expect(stageEqual({ kind: 'model-manager', endpointId: 'lab', endpointField: 'contextTokens' }, { kind: 'model-manager' })).toBe(false);
    expect(stageEqual({ kind: 'model-manager', endpointId: 'lab', endpointField: 'contextTokens' }, { kind: 'model-manager', endpointId: 'lab', endpointField: 'maxOutputTokens' })).toBe(false);
    expect(stageEqual({ kind: 'model-manager', endpointId: 'lab', endpointField: 'contextTokens' }, { kind: 'model-manager', endpointId: 'lab', endpointField: 'contextTokens' })).toBe(true);
  });

  it('both null/undefined', () => {
    expect(stageEqual(null, null)).toBe(true);
    expect(stageEqual(undefined, undefined)).toBe(true);
    expect(stageEqual(null, { kind: 'books' })).toBe(false);
    expect(stageEqual({ kind: 'books' }, null)).toBe(false);
  });

  it('different kinds are not equal', () => {
    expect(stageEqual({ kind: 'books' }, { kind: 'upload' })).toBe(false);
  });

  it('different bookId is not equal', () => {
    expect(
      stageEqual(
        { kind: 'confirm', bookId: 'a', openProfileId: null },
        { kind: 'confirm', bookId: 'b', openProfileId: null },
      ),
    ).toBe(false);
  });

  it('confirm with differing openProfileId is not equal', () => {
    expect(
      stageEqual(
        { kind: 'confirm', bookId: 'ns', openProfileId: null },
        { kind: 'confirm', bookId: 'ns', openProfileId: 'halloran' },
      ),
    ).toBe(false);
  });

  it('ready with differing view is not equal', () => {
    const a: Stage = {
      kind: 'ready',
      bookId: 'ns',
      view: 'cast',
      currentChapterId: 3,
      openProfileId: null,
    };
    const b: Stage = {
      kind: 'ready',
      bookId: 'ns',
      view: 'manuscript',
      currentChapterId: 3,
      openProfileId: null,
    };
    expect(stageEqual(a, b)).toBe(false);
  });

  it('ready with differing currentChapterId is not equal', () => {
    const a: Stage = {
      kind: 'ready',
      bookId: 'ns',
      view: 'cast',
      currentChapterId: 3,
      openProfileId: null,
    };
    const b: Stage = {
      kind: 'ready',
      bookId: 'ns',
      view: 'cast',
      currentChapterId: 7,
      openProfileId: null,
    };
    expect(stageEqual(a, b)).toBe(false);
  });

  it('ready with differing openProfileId is not equal', () => {
    const a: Stage = {
      kind: 'ready',
      bookId: 'ns',
      view: 'cast',
      currentChapterId: 3,
      openProfileId: null,
    };
    const b: Stage = {
      kind: 'ready',
      bookId: 'ns',
      view: 'cast',
      currentChapterId: 3,
      openProfileId: 'halloran',
    };
    expect(stageEqual(a, b)).toBe(false);
  });

  it('identical ready stages are equal', () => {
    const stage: Stage = {
      kind: 'ready',
      bookId: 'ns',
      view: 'cast',
      currentChapterId: 3,
      openProfileId: 'halloran',
    };
    expect(stageEqual(stage, { ...stage })).toBe(true);
  });

  it('same kind + same bookId for non-ready stages are equal', () => {
    expect(
      stageEqual(
        { kind: 'confirm', bookId: 'ns', openProfileId: null },
        { kind: 'confirm', bookId: 'ns', openProfileId: null },
      ),
    ).toBe(true);
    expect(stageEqual({ kind: 'books' }, { kind: 'books' })).toBe(true);
  });

  it('stageEqual distinguishes help focusCode', () => {
    expect(stageEqual({ kind: 'help' }, { kind: 'help' })).toBe(true);
    expect(stageEqual({ kind: 'help', focusCode: 'a' }, { kind: 'help', focusCode: 'b' })).toBe(false);
  });
});

describe('stageToHash — fe-29 help route', () => {
  it('serialises the help stage', () => {
    expect(stageToHash({ kind: 'help' })).toBe('#/help');
    expect(stageToHash({ kind: 'help', focusCode: 'vram-spill' })).toBe('#/help?code=vram-spill');
  });
});

/* #3084 F7 — the Advanced Settings deep link. `fixHref` (src/lib/failure-fixes.ts)
   builds every "How to fix" link through stageToHash, so these two round-trip
   cases are the contract that keeps the run-error's link and AdvancedRoute's
   `?focus=` reader spelling the same URL. */
describe('stageToHash / stageEqual — #3084 F7 advanced focus deep link', () => {
  it('serialises the advanced stage with and without a focus key', () => {
    expect(stageToHash({ kind: 'advanced' })).toBe('#/advanced');
    expect(stageToHash({ kind: 'advanced', focusKey: 'analyzer.gemini.maxInputTokensPerRequest' })).toBe(
      '#/advanced?focus=analyzer.gemini.maxInputTokensPerRequest',
    );
  });

  it('percent-encodes a key that needs it, so the round-trip survives the hash', () => {
    /* A knob key is normally dotted-and-plain, but the URL is built by
       URLSearchParams — pin that a '/' or '&' in a future key cannot split the
       query string (wave 5 widens this same param). */
    expect(stageToHash({ kind: 'advanced', focusKey: 'a/b&c' })).toBe('#/advanced?focus=a%2Fb%26c');
  });

  it('stageEqual distinguishes advanced focusKey, mirroring help focusCode', () => {
    expect(stageEqual({ kind: 'advanced' }, { kind: 'advanced' })).toBe(true);
    /* Without this the second deep link into an already-open Advanced view
       reads as "same stage" and useHydrateStage never re-runs, so the
       scroll-and-highlight silently does not fire. */
    expect(stageEqual({ kind: 'advanced', focusKey: 'a' }, { kind: 'advanced', focusKey: 'b' })).toBe(
      false,
    );
    expect(stageEqual({ kind: 'advanced', focusKey: 'a' }, { kind: 'advanced' })).toBe(false);
  });
});

describe('helpHrefForFailureCode — fe-29', () => {
  it('helpHrefForFailureCode maps codes to help anchors', () => {
    expect(helpHrefForFailureCode('vram-spill')).toBe('#/help?code=vram-spill');
    expect(helpHrefForFailureCode('unknown')).toBeNull();
    expect(helpHrefForFailureCode(undefined)).toBeNull();
  });

  it('fs-38 Wave 3b2: maps cloned-voice-broken to its help anchor', () => {
    expect(helpHrefForFailureCode('cloned-voice-broken')).toBe('#/help?code=cloned-voice-broken');
  });
});

describe('advanced stage — reasoningFocus deep link (#3084 wave 5a, F7)', () => {
  it('round-trips engine and model through the hash', () => {
    const hash = stageToHash({ kind: 'advanced', reasoningFocus: { engine: 'gemini', model: 'gemini-3.6-flash' } });
    expect(hash).toBe('#/advanced?reasoningEngine=gemini&reasoningModel=gemini-3.6-flash');
  });
  it('encodes an Ollama tag containing a colon', () => {
    const hash = stageToHash({ kind: 'advanced', reasoningFocus: { engine: 'ollama', model: 'qwen3.5:4b' } });
    expect(hash).toBe('#/advanced?reasoningEngine=ollama&reasoningModel=qwen3.5%3A4b');
  });
  it('plain #/advanced is unchanged with no reasoningFocus', () => {
    expect(stageToHash({ kind: 'advanced' })).toBe('#/advanced');
  });
  it('stageEqual treats two different reasoningFocus values as different stages', () => {
    const a = { kind: 'advanced' as const, reasoningFocus: { engine: 'gemini' as const, model: 'gemini-3.6-flash' } };
    const b = { kind: 'advanced' as const, reasoningFocus: { engine: 'gemini' as const, model: 'gemini-3.5-flash' } };
    expect(stageEqual(a, b)).toBe(false);
    expect(stageEqual(a, a)).toBe(true);
  });
});
