import { describe, expect, it } from 'vitest';
import { buildNameIndex } from './name-matcher.js';
import { conventionsFor } from './lang/index.js';
import { parseChapterStructure } from './parser.js';
import { splitEvidencedInteriorTurns } from './paragraph-recovery.js';

const ru = conventionsFor('ru')!;
const idx = buildNameIndex([{ id: 'anton', name: 'Антон' }, { id: 'olga', name: 'Ольга' }], ru);
const spansOf = (paras: ReturnType<typeof parseChapterStructure>) => paras.flatMap((p) => p.spans);
const speechOf = (paras: ReturnType<typeof parseChapterStructure>) =>
  spansOf(paras).filter((s) => s.kind === 'speech');

describe('paragraph-recovery — splitEvidencedInteriorTurns (on by default, conservative)', () => {
  it('splits a genuine interior turn that carries a verb tag', () => {
    const body = 'Он вошёл. — Привет, — сказал Антон.';
    const out = splitEvidencedInteriorTurns(body, idx);
    expect(out).toBe('Он вошёл.\n— Привет, — сказал Антон.');
  });

  it.each([
    ['Дверь скрипнула. — Снег! — сказал Антон.', 'Дверь скрипнула.\n— Снег! — сказал Антон.'],
    ['Дверь скрипнула. — Снег?.. — сказал я.', 'Дверь скрипнула.\n— Снег?.. — сказал я.'],
    ['Дверь скрипнула. — Снег… — сказал Антон. — Опять!', 'Дверь скрипнула.\n— Снег… — сказал Антон. — Опять!'],
    [
      'Дверь скрипнула. — Снег! — сказал Антон. — Много? — спросила Ольга.',
      'Дверь скрипнула.\n— Снег! — сказал Антон.\n— Много? — спросила Ольга.',
    ],
    // The tag is not a turn of its own, whatever follows it.
    [
      'Дверь скрипнула. — Снег! — сказал Антон, — и много, — сказал Антон.',
      'Дверь скрипнула.\n— Снег! — сказал Антон, — и много, — сказал Антон.',
    ],
  ])('splits a turn whose speech ends in ! ? or … (#6593): %s', (body, out) => {
    expect(splitEvidencedInteriorTurns(body, idx)).toBe(out);
  });

  it.each([
    'Дверь скрипнула. — Снег! — сказал он.',
    'Дверь скрипнула. — Снег! — Антон сказал это потом.',
    'Дверь скрипнула! — сказал Антон.',
  ])('leaves a line with no such turn alone (#6593): %s', (body) => {
    expect(splitEvidencedInteriorTurns(body, idx)).toBe(body);
  });

  const esCast = buildNameIndex(
    [{ id: 'ana', name: 'Ana' }, { id: 'luis', name: 'Luis' }],
    conventionsFor('es')!,
  );
  const frCast = buildNameIndex(
    [{ id: 'anne', name: 'Anne' }, { id: 'luc', name: 'Luc' }],
    conventionsFor('fr')!,
  );

  it.each([
    ['Ana miró. —¡Nieve! —dijo Ana. Luego calló.', 'Ana miró.\n—¡Nieve! —dijo Ana. Luego calló.'],
    ['Ana miró. —¿Nieve? —preguntó Ana—. Es tarde.', 'Ana miró.\n—¿Nieve? —preguntó Ana—. Es tarde.'],
    ['Ana miró. —Nieve… —dijo Ana. Luego calló.', 'Ana miró.\n—Nieve… —dijo Ana. Luego calló.'],
    ['Ana miró. —Nieve... —dijo Ana. Luego calló.', 'Ana miró.\n—Nieve... —dijo Ana. Luego calló.'],
  ])('splits a Spanish turn whose speech ends in ! ? or … (#6804): %s', (body, out) => {
    const got = splitEvidencedInteriorTurns(body, esCast);
    expect(got).toBe(out);
    expect(got).toHaveLength(body.length);
  });

  it.each([
    ['Anne regarda. — De la neige ! — dit Anne. Puis rien.', 'Anne regarda.\n— De la neige ! — dit Anne. Puis rien.'],
    ['Anne regarda. — De la neige… — murmura Anne. Puis rien.', 'Anne regarda.\n— De la neige… — murmura Anne. Puis rien.'],
    [
      'Anne regarda. — De la neige ! — dit Anne. — Allons, — dit Luc.',
      'Anne regarda.\n— De la neige ! — dit Anne.\n— Allons, — dit Luc.',
    ],
  ])('splits a French turn whose speech ends in ! ? or … (#6804): %s', (body, out) => {
    const got = splitEvidencedInteriorTurns(body, frCast);
    expect(got).toBe(out);
    expect(got).toHaveLength(body.length);
  });

  it.each([
    'Ana miró. —¡Nieve! —gritó ella. Luego calló.',
    '¡Nieve! —dijo Ana.',
    '¡Qué frío! —pensaba en su casa— y Ana dijo que no.',
  ])('leaves a Spanish line with no such turn alone (#6804): %s', (body) => {
    expect(splitEvidencedInteriorTurns(body, esCast)).toBe(body);
  });

  /* The words of each speech span, per recovered dialogue paragraph. Offsets are read off the
     input body, so a shifted offset shows up as wrong words. */
  const turnsOf = (body: string, cast: typeof esCast) => {
    const paras = parseChapterStructure(body, cast);
    expect(paras.at(-1)!.end).toBe(body.length);
    return paras
      .filter((p) => p.kind === 'dialogue')
      .map((p) => p.spans.filter((s) => s.kind === 'speech').map((s) => body.slice(s.start, s.end).trim()));
  };

  it.each([
    ['es', 'Ana miró. —Nieve —dijo Ana. Luego calló.', ['Nieve']],
    ['es', 'Ana miró. —Nieve —dijo Ana—. Es tarde.', ['Nieve']],
    ['es', 'Ana miró. —Nieve —dijo Ana. —Vamos —dijo Luis.', ['Nieve', 'Vamos']],
    ['fr', 'Anne regarda. — De la neige ! dit Anne. Puis rien.', ['De la neige !']],
    ['fr', 'Anne regarda. — De la neige, dit Anne. Puis rien.', ['De la neige,']],
  ])('recovers a %s turn by the tag forms the parser knows (#6804): %s', (lang, body, spoken) => {
    const turns = turnsOf(body, lang === 'es' ? esCast : frCast);
    expect(turns.map((t) => t[0])).toEqual(spoken);
    expect(turns.flat().join(' ')).not.toMatch(/dijo|dit/);
  });

  it.each([
    ['es', 'Ana miró. —Nieve —dijo él. Luego calló.'],
    ['fr', 'Anne regarda. — De la neige ! dit-il. Puis rien.'],
    ['es', 'Ana miró. —La casa —vieja y fría— era de Ana.'],
    // The name stands in front of the tag, not in it.
    ['es', 'Ana miró. —La casa de Ana —dijo él. Luego calló.'],
    // The name stands behind the dash that closes the tag.
    ['es', 'Ana miró. —Nieve —dijo él—. Ana es tarde.'],
  ])('leaves a %s turn that names nobody as narration (#6804): %s', (lang, body) => {
    const paras = parseChapterStructure(body, lang === 'es' ? esCast : frCast);
    expect(paras.map((p) => p.kind)).toEqual(['narration']);
  });

  it.each([
    ['ru', 'Дверь скрипнула. — Снег — сказал Антон. Потом тишина.'],
    ['de', 'Anna sah auf. —Schnee —sagte Anna. Dann schwieg sie.'],
  ])('reads a %s line as the two-argument recovery does (#6804): %s', (lang, body) => {
    const cast = buildNameIndex(
      [{ id: 'a', name: lang === 'ru' ? 'Антон' : 'Anna' }],
      conventionsFor(lang)!,
    );
    const recovered = splitEvidencedInteriorTurns(body, cast);
    expect(parseChapterStructure(body, cast)).toEqual(
      parseChapterStructure(recovered, cast, { recoverMidParagraphTurns: false }),
    );
  });

  /* Every paragraph with every one of its spans. */
  const readingOf = (body: string, cast: typeof esCast) => {
    const paras = parseChapterStructure(body, cast);
    expect(paras.at(-1)!.end).toBe(body.length);
    expect(splitEvidencedInteriorTurns(body, cast)).toHaveLength(body.length);
    return paras.map((p) => [
      p.kind,
      ...p.spans.map((s) => `${s.kind}: ${body.slice(s.start, s.end).trim()}`),
    ]);
  };
  const castOf = (lang: string) => (lang === 'es' ? esCast : frCast);

  it.each([
    [
      'es',
      'Ana miró. —Nieve —dijo Ana. Luego calló.',
      [['narration', 'narration: Ana miró.'], ['dialogue', 'speech: Nieve', 'tag: —dijo Ana.'], ['narration', 'narration: Luego calló.']],
    ],
    [
      'es',
      'Ana miró. —¡Vamos! —dijo Ana. Y salió sin decir palabra.',
      [['narration', 'narration: Ana miró.'], ['dialogue', 'speech: ¡Vamos!', 'tag: —dijo Ana.'], ['narration', 'narration: Y salió sin decir palabra.']],
    ],
    [
      'fr',
      'Anne regarda. — De la neige ! dit Anne. Puis elle se tut.',
      [['narration', 'narration: Anne regarda.'], ['dialogue', 'speech: De la neige !', 'tag: dit Anne.'], ['narration', 'narration: Puis elle se tut.']],
    ],
    [
      'fr',
      'Anne regarda. — Allons ! — dit Anne. Et elle sortit sans un mot.',
      [['narration', 'narration: Anne regarda.'], ['dialogue', 'speech: Allons !', 'tag: — dit Anne.'], ['narration', 'narration: Et elle sortit sans un mot.']],
    ],
  ])('keeps the words behind a recovered %s turn as narration (#6804): %s', (lang, body, reading) => {
    expect(readingOf(body, castOf(lang))).toEqual(reading);
  });

  it.each([
    [
      'Ana miró. —¿Nieve? —preguntó Ana—. Es tarde.',
      [['narration', 'narration: Ana miró.'], ['dialogue', 'speech: ¿Nieve?', 'tag: —preguntó Ana—.', 'speech: Es tarde.']],
    ],
    [
      'Ana miró. —Nieve —dijo Ana. —Vamos —dijo Luis.',
      [['narration', 'narration: Ana miró.'], ['dialogue', 'speech: Nieve', 'tag: —dijo Ana.'], ['dialogue', 'speech: Vamos', 'tag: —dijo Luis.']],
    ],
  ])('adds no break behind a closed tag or before a dash (#6804): %s', (body, reading) => {
    expect(readingOf(body, esCast)).toEqual(reading);
  });

  it.each([
    ['fr', 'Il entra. « Es-tu prêt ? demanda-t-il. — Oui, monsieur. — Alors partons, dit Luc. »', 'Es-tu prêt ?'],
    ['es', 'Ana calló. «Nadie vendrá. —Nada —dijo Luis». Fin.', 'Nadie vendrá.'],
  ])('breaks no %s line inside «…» (#6804): %s', (lang, body, spoken) => {
    const cast = castOf(lang);
    expect(splitEvidencedInteriorTurns(body, cast)).toBe(body);
    expect(parseChapterStructure(body, cast)).toEqual(
      parseChapterStructure(body, cast, { recoverMidParagraphTurns: false }),
    );
    expect(readingOf(body, cast).flat().filter((s) => s.startsWith('speech:')).join(' ')).toContain(spoken);
  });

  it('still recovers a turn behind a closed «…» (#6804)', () => {
    expect(readingOf('Ana leyó «Fin». —Nieve —dijo Ana.', esCast)).toEqual([
      ['narration', 'narration: Ana leyó «Fin».'],
      ['dialogue', 'speech: Nieve', 'tag: —dijo Ana.'],
    ]);
  });

  it.each([
    ['ru', 'Он вошёл. «Никто. — Снег, — сказал Антон. Всё.»', 'Он вошёл. «Никто.\n— Снег, — сказал Антон. Всё.»'],
    ['de', 'Anna sah auf. «Niemand. —Nein, —sagte Anna. Ende.»', 'Anna sah auf. «Niemand. —Nein, —sagte Anna. Ende.»'],
  ])('leaves %s recovery as it was (#6804): %s', (lang, body, out) => {
    const cast = buildNameIndex(
      [{ id: 'a', name: lang === 'ru' ? 'Антон' : 'Anna' }],
      conventionsFor(lang)!,
    );
    expect(splitEvidencedInteriorTurns(body, cast)).toBe(out);
  });

  it('does NOT split a narration tail prefixed by a dash (no tag → no evidence)', () => {
    const body = 'Выну… — Толик отличался запасливостью, выработанной за долгие годы.';
    const out = splitEvidencedInteriorTurns(body, idx);
    expect(out).toBe(body); // unchanged: no fabrication
  });

  it('looks for a verb at the start of a word, as the parser does (#6681)', () => {
    const esIdx = buildNameIndex([{ id: 'ana', name: 'Ana' }], conventionsFor('es')!);
    const body = 'Era tarde. — La puerta crujió, — encontró Ana la llave.';
    expect(splitEvidencedInteriorTurns(body, esIdx)).toBe(body);
    expect(speechOf(parseChapterStructure(body, esIdx))).toHaveLength(0);
  });

  it('does NOT split an apposition dash (no sentence end before it)', () => {
    const body = 'Сумрак — это не место, а состояние.';
    const out = splitEvidencedInteriorTurns(body, idx);
    expect(out).toBe(body);
  });

  it('is a no-op on already-dialogue lines (nothing hidden)', () => {
    const body = '— Привет, — сказал Антон. Он вошёл.';
    const out = splitEvidencedInteriorTurns(body, idx);
    expect(out).toBe(body);
  });

  it('recovery path surfaces the interior turn as a dialogue paragraph with speaker', () => {
    const body = 'Он вошёл. — Привет, — сказал Антон. Он сел.';
    const without = parseChapterStructure(body, idx, { recoverMidParagraphTurns: false });
    // recovery disabled: the whole narration-open line stays one narration paragraph
    expect(without.map((p) => p.kind)).toEqual(['narration']);
    expect(spansOf(without).filter((s) => s.kind === 'speech')).toHaveLength(0);

    const withRecovery = parseChapterStructure(body, idx); // recovery ON by default
    const speech = speechOf(withRecovery);
    expect(speech).toHaveLength(1);
    expect(speech[0].speaker).toEqual({ characterId: 'anton', source: 'tag-name' });
  });

  it('does NOT fabricate a speech span from a narration tail even in recovery mode', () => {
    const body = 'Выну… — Толик отличался запасливостью за долгие годы. Он сел.';
    const paras = parseChapterStructure(body, idx, { recoverMidParagraphTurns: true });
    const speech = speechOf(paras);
    expect(speech).toHaveLength(0); // narration stays narration
    expect(paras[0].kind).toBe('narration');
  });

  it('recovers TWO interior turns when each carries a verb tag', () => {
    const body = 'Он вошёл. — Привет, — сказал Антон. — Здравствуй, — ответила Ольга. Он сел.';
    const paras = parseChapterStructure(body, idx, { recoverMidParagraphTurns: true });
    const speech = speechOf(paras);
    expect(speech).toHaveLength(2);
    expect(speech[0].speaker).toEqual({ characterId: 'anton', source: 'tag-name' });
    expect(speech[1].speaker?.characterId).toBe('olga');
  });

  it('standalone transform: inserts a line break at BOTH evidenced turns (asserts the intermediate body)', () => {
    const body = 'Он вошёл. — Привет, — сказал Антон. — Здравствуй, — ответила Ольга. Он сел.';
    const out = splitEvidencedInteriorTurns(body, idx);
    expect(out).toBe('Он вошёл.\n— Привет, — сказал Антон.\n— Здравствуй, — ответила Ольга. Он сел.');
  });

  it('rejects a candidate whose tag lacks a speech/beat verb (no split, no fabrication)', () => {
    const body = 'Он вошёл. — Привет, — Ольга насмешливо посмотрела в окно.';
    const paras = parseChapterStructure(body, idx, { recoverMidParagraphTurns: true });
    // the interior segment has a tag but no verb → must NOT be promoted to speech
    expect(speechOf(paras)).toHaveLength(0);
  });

  it('does NOT promote a narration prefix that precedes a later verb-tagged turn (blocking regression)', () => {
    const body = 'Он вошёл. — Толик молчал, глядя в окно. — Привет, — сказал Антон.';
    const paras = parseChapterStructure(body, idx, { recoverMidParagraphTurns: true });
    const speech = speechOf(paras);
    // the narration prefix "Толик молчал…" must NOT become speech; only the
    // later verb-tagged turn recovers
    expect(speech).toHaveLength(1);
    expect(speech[0].speaker).toEqual({ characterId: 'anton', source: 'tag-name' });
    // slice the TRANSFORMED body (recovery is length-preserving, so offsets
    // match the original body too), not the original — kept on the transformed body
    // as the recovered text is what the parser saw.
    const transformed = splitEvidencedInteriorTurns(body, idx);
    expect(transformed.slice(speech[0].start, speech[0].end)).toContain('Привет');
  });

  it('does NOT fabricate speech from a beat-verb narration interruption (interior beat, no speaker anchor)', () => {
    // "Thrift is a distinguishing trait. He nodded — and continued." is narration;
    // the ", — и продолжил" beat-verb tag alone must NOT promote the leading narration.
    const body = 'Он замер. — Запасливость — отличительная черта. Он кивнул, — и продолжил.';
    const paras = parseChapterStructure(body, idx, { recoverMidParagraphTurns: true });
    expect(speechOf(paras)).toHaveLength(0);
  });

  it('does NOT fabricate speech from a participial narration clause (tag is not named/first-person)', () => {
    const body = 'Он посмотрел на неё. — Увидев слёзы, — он покачал головой и ушёл.';
    const paras = parseChapterStructure(body, idx, { recoverMidParagraphTurns: true });
    expect(speechOf(paras)).toHaveLength(0);
  });

  it('does NOT fabricate speech when the tag is a mentally-qualified pronoun beat (no name/я)', () => {
    const body = 'Он вошёл. — Картина, — воскликнул он мысленно, глядя на холст, — висела криво.';
    const paras = parseChapterStructure(body, idx, { recoverMidParagraphTurns: true });
    expect(speechOf(paras)).toHaveLength(0);
  });

  it('recovers a FIRST-PERSON turn (tag anchors я → the narrator)', () => {
    const body = 'Он подошёл. — Возьми, — сказал я. Он взял диск.';
    const paras = parseChapterStructure(body, idx, { recoverMidParagraphTurns: true });
    const speech = speechOf(paras);
    expect(speech).toHaveLength(1);
  });

  it('clean chapter (fine-grained, all lines dash-open) recovers +0 spans', () => {
    const body = [
      '— Привет, — сказал Антон.',
      'Он сел на стул.',
      '— Здравствуй, — ответила Ольга. Как дела?',
      'Она улыбнулась.',
    ].join('\n');
    const without = spansOf(parseChapterStructure(body, idx)).filter((s) => s.kind === 'speech').length;
    const withRecovery = spansOf(parseChapterStructure(body, idx, { recoverMidParagraphTurns: true })).filter(
      (s) => s.kind === 'speech',
    ).length;
    expect(withRecovery).toBe(without); // zero fabrication/regression on intact structure
  });

  describe('cut offsets are applied in UTF-16 space (astral characters)', () => {
    it('U1 one astral char before the cut still splits, length preserved', () => {
      const body = 'Он вошёл 😀. — Привет, — сказал Антон.';
      const out = splitEvidencedInteriorTurns(body, idx);
      expect(out).toBe('Он вошёл 😀.\n— Привет, — сказал Антон.');
      expect(out.length).toBe(body.length);
    });

    it('U2 two astral chars before the cut put the break before the dash', () => {
      const body = 'Он вошёл 😀😀. — Привет, — сказал Антон.';
      const out = splitEvidencedInteriorTurns(body, idx);
      expect(out).toBe('Он вошёл 😀😀.\n— Привет, — сказал Антон.');
      expect(out.length).toBe(body.length);
    });

    it('U3 astral char then two evidenced turns splits both', () => {
      const body = 'Он вошёл 😀. — Привет, — сказал Антон. — Пока, — сказала Ольга.';
      const out = splitEvidencedInteriorTurns(body, idx);
      expect(out).toBe('Он вошёл 😀.\n— Привет, — сказал Антон.\n— Пока, — сказала Ольга.');
      expect(out.length).toBe(body.length);
    });

    it('U4 no astral chars stays byte-identical to the pre-fix output', () => {
      const body = 'Он вошёл. — Привет, — сказал Антон. — Пока, — сказала Ольга.';
      const out = splitEvidencedInteriorTurns(body, idx);
      expect(out).toBe('Он вошёл.\n— Привет, — сказал Антон.\n— Пока, — сказала Ольга.');
      expect(out.length).toBe(body.length);
    });

    it('U6 astral char BETWEEN two cuts splits both at the right offsets', () => {
      const body = 'Он вошёл. — Привет, — сказал Антон 😀. — Пока, — сказала Ольга.';
      const out = splitEvidencedInteriorTurns(body, idx);
      expect(out).toBe('Он вошёл.\n— Привет, — сказал Антон 😀.\n— Пока, — сказала Ольга.');
      expect(out.length).toBe(body.length);
    });

    it('U5 non-whitespace before the dash is still skipped', () => {
      const body = 'Он вошёл 😀.— Привет, — сказал Антон.';
      expect(splitEvidencedInteriorTurns(body, idx)).toBe(body);
    });
  });
});