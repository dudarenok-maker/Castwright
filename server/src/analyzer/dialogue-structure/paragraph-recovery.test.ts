import { describe, expect, it } from 'vitest';
import { buildNameIndex } from './name-matcher.js';
import { conventionsFor } from './lang/index.js';
import { parseChapterStructure } from './parser.js';
import { splitEvidencedInteriorTurns } from './paragraph-recovery.js';
import { stripAudioTagsKeepingLines } from '../../parsers/audio-tags.js';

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

  /* A dash behind a full stop opens a turn, never the tag of the turn in front of it. */
  it('leaves a Spanish turn with a full stop before its tag dash as it was (#6804)', () => {
    const body = 'Ana miró. —Voy. —dijo Ana. Luego calló.';
    expect(parseChapterStructure(body, esCast).map((p) => p.kind)).toEqual(['narration']);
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
    ['ru', 'Он вошёл. — Да. «Нет», — сказал Антон.', 'Он вошёл.\n— Да. «Нет», — сказал Антон.'],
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
/* #6804 review — where a recovered es or fr turn ends. */
describe('paragraph-recovery — the end of a recovered es or fr turn (#6804)', () => {
  const casts = {
    es: buildNameIndex(
      [{ id: 'marta', name: 'Marta' }, { id: 'diego', name: 'Diego' }],
      conventionsFor('es')!,
    ),
    fr: buildNameIndex(
      [{ id: 'claire', name: 'Claire' }, { id: 'hugo', name: 'Hugo' }],
      conventionsFor('fr')!,
    ),
  };
  /* `⏎` stands for a paragraph break the recovery adds, in place of one space. */
  const breaks = (lang: 'es' | 'fr', marked: string) => {
    const body = marked.replace(/⏎/g, ' ');
    let got = '';
    const paras = parseChapterStructure(body, casts[lang]);
    expect(paras.at(-1)!.end).toBe(body.length);
    let at = 0;
    for (const p of paras) {
      got += p.start === 0 ? '' : '⏎';
      got += body.slice(p.start, p.end);
      expect(p.start).toBe(at);
      at = p.end + 1;
    }
    expect(got).toBe(marked);
  };

  it.each([
    ['es', 'Marta abrió la ventana.⏎—¡Hay niebla! —dijo Marta.⏎Luego calló. Diego —y esto era raro— no contestó. El puerto dormía.'],
    ['es', 'Marta abrió la ventana.⏎—¡Hay niebla! —dijo Marta.⏎La casa —vieja y fría— dormía junto al río.'],
    ['es', 'Marta abrió la ventana.⏎—¡Hay niebla! —dijo Marta.⏎Entre 1914—1918 no hubo barcos y el puerto quedó vacío.'],
    ['fr', 'Claire ouvrit la fenêtre.⏎— Du brouillard ! — dit Claire.⏎Puis elle se tut. La maison — vieille et froide — dormait là.'],
  ] as const)('takes no later dash of the narration for the closing one (%s): %s', breaks);

  it.each([
    ['es', 'Marta esperó.⏎—Voy —dijo Marta.⏎«Está loco», pensó Diego.'],
    ['fr', 'Claire attendit.⏎— Au port, dit Hugo, et je reviens. »⏎Claire ferma la porte. La nuit tombait.'],
  ] as const)('ends a turn in front of a quotation and behind an unmatched » (%s): %s', breaks);

  it.each([
    ['es', 'Marta esperó.⏎—Voy —dijo Marta.⏎“Está loco”, pensó Diego. La noche caía.'],
    ['es', 'Marta esperó.⏎—Voy —dijo Marta.⏎"Está loco", pensó Diego. La noche caía.'],
    ['es', 'Marta esperó.⏎—¡Voy! —dijo Marta.⏎“Está loco. Nadie sale con esta niebla.” Diego calló.'],
    ['es', 'Marta esperó.⏎—¡Voy! —dijo Marta.⏎"Está loco. Nadie sale con esta niebla." Diego calló.'],
    ['fr', 'Claire attendit.⏎— Au port ! — dit Hugo.⏎“Il est fou”, pensa Claire.'],
    ['fr', 'Claire attendit.⏎— Au port ! — dit Hugo.⏎"Il est fou", pensa Claire.'],
    // The quotation stands behind a tag that goes on behind a comma, so only it ends the turn.
    ['es', 'Marta esperó.⏎—Voy —dijo Marta—, y voy.⏎“Está loco”, pensó Diego.'],
    ['fr', 'Claire attendit.⏎— Au port, dit Hugo, et je reviens ?⏎“Il est fou”, pensa Claire.'],
    ['fr', 'Claire attendit.⏎— Au port, dit Hugo, et je reviens. ”⏎Claire ferma la porte. La nuit tombait.'],
    ['es', 'Marta esperó.⏎—Voy —dijo Marta—, y voy. ”⏎Marta cerró la puerta.'],
    // French sets a space inside its marks.
    ['fr', 'Claire attendit.⏎— Au port ! — dit Hugo.⏎“ Il est fou ”, pensa Claire.'],
    ['fr', 'Claire attendit.⏎— Au port ! — dit Hugo.⏎" Il est fou ", pensa Claire.'],
    // An unmatched mark ends the turn where a quotation opens behind it.
    ['fr', 'Claire attendit.⏎— Au port, dit Hugo, et je reviens ”⏎“Oui” ou non.'],
    ['fr', 'Claire attendit.⏎— Au port, dit Hugo, et je reviens ”⏎"Oui" ou non.'],
    // A quotation behind a quotation mark that stands inside another: the outer one goes on.
    ['fr', 'Claire attendit.⏎— Lisez « le mot “Fin” » Claire, dit Hugo.'],
  ] as const)('ends a turn at a “…” or "…" quotation too (%s): %s', breaks);

  it.each([
    // A `”` in front of a lowercase word ends nothing, nor does one that closes a quotation.
    ['fr', 'Claire attendit.⏎— Au port, dit Hugo ” et je reste.⏎Puis rien.'],
    ['fr', 'Claire attendit.⏎— Lisez “Fin” Claire, dit Hugo.'],
    // A straight mark with a space behind it may close, so it opens nothing.
    ['fr', 'Claire attendit.⏎— Au port ! — dit Hugo — voyez. " dit-on.'],
    // No turn is cut out of a “…” quotation.
    ['fr', 'Claire lut : “Fin ! — Non, dit Hugo.” La nuit tombait.'],
    // Nor out of a "…" one, whose marks show their side by the spacing or only by their order.
    ['fr', 'Claire lut : "Fin ! — Non, dit Hugo." La nuit tombait.'],
    ['fr', 'Claire lut : " Fin ! — Non, dit Hugo. " La nuit tombait.'],
    ['es', 'Marta leyó: "Fin. —No —dijo Diego." La noche caía.'],
  ] as const)('does not end or cut a turn at this quotation mark (%s): %s', breaks);

  it.each([
    ['es', 'Marta abrió la ventana.⏎—Hay niebla —dijo Marta.⏎—¿Dónde?'],
    ['fr', 'Claire ouvrit.⏎— Du brouillard ! dit Claire.⏎— Où ?'],
  ] as const)('gives an untagged next turn its own line (%s): %s', breaks);

  it.each([
    ['es', 'Marta esperó. —Nada. Caminó hasta el puerto. Por la tarde vio el mar. «Qué niebla» —dijo Diego.'],
    ['fr', 'Claire attendit. — Au port. » Claire ferma la porte. « Non, répondit Hugo. Je ne saurais le dire. » La nuit tombait.'],
  ] as const)('takes no evidence from beyond the end of a turn (%s): %s', breaks);

  it.each([
    ['es', 'Marta miró.⏎—¡Niebla! —dijo el Sr. Diego.⏎Luego calló.'],
    ['es', 'Marta miró.⏎—¡Niebla! —dijo la Sra. Marta.⏎Luego calló.'],
    ['es', 'Marta miró.⏎—¡Niebla! —dijo Marta a la Srta. López.⏎Luego calló.'],
    ['es', 'Marta miró.⏎—¡Niebla! —dijo D. Diego.⏎Luego calló.'],
    ['es', 'Marta miró.⏎—¡Niebla! —dijo Marta a Dña. Inés.⏎Luego calló.'],
    ['es', 'Marta miró.⏎—¡Niebla! —dijo el Dr. Diego.⏎Luego calló.'],
    ['es', 'Marta miró.⏎—¡Niebla! —dijo Diego J. Ruiz.⏎Luego calló.'],
    ['fr', 'Claire regarda.⏎— Du brouillard ! dit Claire à Mme. Durand.⏎Puis rien.'],
    ['fr', 'Claire regarda.⏎— Du brouillard ! dit Claire à Mlle. Durand.⏎Puis rien.'],
    ['fr', 'Claire regarda.⏎— Du brouillard ! — dit Claire à MM. Dupont et Roux.⏎Puis rien.'],
    ['fr', 'Claire regarda.⏎— Du brouillard ! — dit Claire à M. Hugo.⏎Puis rien.'],
    ['fr', 'Claire regarda.⏎— Du brouillard ! — dit Claire de St. Malo.⏎Puis rien.'],
    ['es', 'Marta miró.⏎—¡Niebla! —dijo Marta a la Dra. Inés.⏎Luego calló.'],
    ['es', 'Marta miró.⏎—¡Niebla! —dijo Marta en Sta. Fe.⏎Luego calló.'],
    ['es', 'Marta miró.⏎—¡Niebla! —dijo Marta en Sto. Tomé.⏎Luego calló.'],
    ['fr', 'Claire regarda.⏎— Du brouillard ! — dit Claire à Ste. Anne.⏎Puis rien.'],
    ['fr', 'Claire regarda.⏎— Du brouillard ! — dit Claire à Mgr. Durand.⏎Puis rien.'],
    ['es', 'Marta miró.⏎—¡Niebla! —dijo Marta a Fr. Luis.⏎Luego calló.'],
  ] as const)('ends no tag behind an abbreviation (%s): %s', breaks);

  it.each([
    ['es', 'Marta miró.⏎—¡Niebla! —dijo Marta de la ONU.⏎Luego calló.'],
    ['es', 'Marta miró.⏎—¡Niebla! —dijo Marta…⏎Luego calló.'],
    ['es', 'Marta miró.⏎—¡Niebla! —dijo Marta.⏎¡Qué frío hacía!'],
    ['es', 'Marta miró.⏎—¡Niebla! —dijo Marta.⏎¿Quién lo diría?'],
    ['fr', 'Claire attendit.⏎— Viens, dit Hugo, vite !⏎« Non », pensa Claire.'],
  ] as const)('ends a turn at a sentence end (%s): %s', breaks);

  it.each([
    // The untagged next turn has a tag of its own, which ends like any other.
    ['es', 'Marta miró.⏎—¡Niebla! —dijo Marta.⏎—¿Dónde? —preguntó él.⏎Luego calló.'],
    ['es', 'Marta miró.⏎—Niebla —dijo Marta.⏎—Allí —respondió él.⏎Luego calló.'],
  ] as const)('reads a next turn given its own line as a turn (%s): %s', breaks);

  it.each([
    // A `»` in front of a lowercase word ends nothing: the tag follows it.
    ['fr', 'Claire attendit.⏎— Au port » dit Hugo.⏎Puis rien.'],
    // Nor does one that closes a quotation the turn holds.
    ['fr', 'Claire attendit.⏎— Lisez « Fin » Claire, dit Hugo.'],
    // A quotation behind a title does not open a sentence.
    ['es', 'Marta miró.⏎—¡Niebla! —dijo Marta al Sr. «Tuerto».'],
  ] as const)('does not end a turn at this mark (%s): %s', breaks);

  // The tag clause of `—Niebla—dijo Marta.` has no dash of its own to close it.
  it('recovers a turn whose tag dash has no space', () => {
    breaks('es', 'Marta miró.⏎—Niebla—dijo Marta.⏎Luego calló.');
  });

  it('keeps the first tag of a clause that a second tag runs into', () => {
    breaks('fr', 'Claire regarda.⏎— Bien ! dit Claire — répondit-il.⏎Puis rien.');
  });

  // The clause stops where speech resumes, so the name in that speech is no evidence.
  it('takes no evidence from the speech between two tags', () => {
    breaks('es', 'Marta miró. —Bien —dijo él—: que venga Marta —dijo luego. Calló.');
  });

  it.each([
    // A closing mark with no partner starts no quotation, and neither does an inch or second mark.
    'Claire lut 5" de fil.⏎— Non, dit Hugo.⏎Puis "rien".',
    'Claire dit fin" puis.⏎— Non, dit Hugo.⏎Puis "rien".',
  ])('pairs no straight mark across a turn: %s', (marked) => breaks('fr', marked));

  // A closed pair is over: the next spaced mark opens a new one.
  it('pairs a spaced straight mark once', () => {
    breaks('fr', 'Claire lut " Oui. " tel quel.⏎— Non, dit Hugo.⏎Puis " rien ".');
  });

  it('pairs a `»` with the nearest `«` in front of it', () => {
    breaks('fr', 'Il lut : « Voici.⏎— Voyez « Fin » Claire, dit Hugo.');
  });

  it('takes no end of a turn from a `»` in front of it', () => {
    breaks('fr', 'Claire lut « Fin » Hugo rit.⏎— Non, dit Hugo.⏎Puis rien.');
  });

  it('takes no evidence from a tag behind a quotation, comma or not', () => {
    breaks('es', 'Marta esperó. —Nada. «Qué niebla», —dijo Diego.');
  });

  it('reads an unevidenced run of tag-like dashes once', () => {
    const body = 'Il entra. ' + '— non ! oui… — oui ! '.repeat(50);
    let reads = 0;
    splitEvidencedInteriorTurns(body, casts.fr, {
      clauses: () => (reads++, []),
      tagEnds: () => ({ unclosed: null, resumed: null }),
    });
    // Every dash behind the first may open a tag, so they all go with it.
    expect(reads).toBe(1);
  });

  it.each([
    // French speech goes on behind a comma or `;`.
    ['fr', 'Claire regarda.⏎— Non, dit Hugo, je reste ici.'],
    ['fr', 'Claire regarda.⏎— Assez, dit Hugo ; restons ici.'],
    // The dash that closes a tag does not open a second one, though a comma stands before it.
    ['es', 'Marta miró.⏎—Lo que hay —exclamó Marta sin contener su cólera,—es que basta. Veremos.'],
    // A spaced hyphen and `--` close a tag as a dash does.
    ['fr', 'Claire regarda.⏎— Non ! - dit Claire - je reste. Puis rien.'],
    ['es', 'Marta miró.⏎—¡No! —dijo Marta-- ya basta. Fin.'],
    // A dash with no space before it gets no break, so no second one either.
    ['es', 'Marta miró.—Niebla —dijo Marta. Luego calló.'],
  ] as const)('adds no second break (%s): %s', breaks);

  it.each([
    // French speech resumed behind a comma stops at its first sentence end.
    'Claire regarda.⏎— Non, dit Hugo, je reste !⏎Puis rien.',
    'Claire regarda.⏎— Non, dit Hugo, je reste.⏎Puis rien.',
    'Claire regarda.⏎— Assez, dit Hugo ; restons ici ?⏎La salle resta muette.',
    // A sentence end in front of the tag, or one before a lowercase word, stops nothing.
    'Claire regarda.⏎— Viens ! Non, dit Hugo, je reste.⏎Puis rien.',
    'Claire regarda.⏎— Non, dit Hugo, moi ! moi je reste.⏎Puis rien.',
    // A next turn with its own tag reads by that tag.
    'Claire ouvrit.⏎— Non ! — dit Hugo — je reste.⏎— Bien ! — dit-il — entrez. Vite.',
  ])('stops French speech at the next full stop: %s', (marked) => breaks('fr', marked));

  it.each([
    // An untagged next turn gets its own line and runs on: no first sentence end stops it.
    'Claire ouvrit.⏎— Du brouillard ! dit Claire.⏎— Où ça ? Elle se tut.',
    'Claire ouvrit.⏎— Non ! — dit Hugo — je reste.⏎— Bien. Elle sortit.',
    'Claire ouvrit.⏎— Non, dit Hugo, je reste.⏎— Bien ! Elle sortit.',
  ])('lets an untagged French next turn run on: %s', (marked) => breaks('fr', marked));

  // The next turn names no speaker, so only the turn in front gives it a line of its own.
  it('reads a French next turn inside an open line as a turn of its own', () => {
    breaks('fr', 'Claire ouvrit.⏎— Non ! — dit Hugo — je reste.⏎— Bien, dit-il, entrez.⏎Il sortit.');
  });

  // The turn ends at the `»`: a dash further on is no part of it, so it needs its own evidence.
  it('gives no line to a French dash behind the end of the turn', () => {
    breaks('fr', 'Claire ouvrit.⏎— Non ! — dit Hugo — je reste. »⏎Il partit. — Bien.');
  });

  it.each([
    'Marta miró.⏎—Niebla —dijo Marta—, y se fue la luz. —Bien —dijo él—, entra. Calló.',
    'Marta miró.⏎—Niebla —dijo Marta—, y se fue la luz. Luego calló.',
    'Marta miró.⏎—¡Niebla! —dijo Marta.⏎—¿Dónde? Nadie contestó.',
    'Marta miró.⏎—¡Niebla! —dijo Marta—. Bien. —Vale. Calló.',
  ])('keeps those two French rules out of Spanish: %s', (marked) => breaks('es', marked));

  /* A line of `length` characters: a turn, then narration to fill it. */
  const lineOf = (lead: string, length: number) => {
    const fill = ' Pasaba el tiempo.'.repeat(300);
    return (lead + fill).slice(0, length - 1) + '.';
  };
  it.each([
    ['es', 'Marta miró. —¡Niebla! —dijo Marta. Luego calló.', 'Marta miró.\n—¡Niebla! —dijo Marta.\nLuego calló.'],
    ['fr', 'Claire regarda. — Du brouillard ! dit Claire. Puis rien.', 'Claire regarda.\n— Du brouillard ! dit Claire.\nPuis rien.'],
    ['es', 'Marta miró. —Niebla, —dijo Marta. Luego calló.', 'Marta miró.\n—Niebla, —dijo Marta.\nLuego calló.'],
  ] as const)('reads a %s line of up to 4000 characters in full: %s', (lang, lead, out) => {
    const body = lineOf(lead, 4000);
    expect(body).toHaveLength(4000);
    const got = parseChapterStructure(body, casts[lang]);
    expect(got.map((p) => body.slice(p.start, p.end)).slice(0, 2)).toEqual(out.split('\n').slice(0, 2));
  });

  it.each([
    // Neither of the two tag forms, so nothing is recovered, as before this change.
    ['es', 'Marta miró. —¡Niebla! —dijo Marta. Luego calló.', ['Marta miró.']],
    ['fr', 'Claire regarda. — Du brouillard ! dit Claire. Puis rien.', ['Claire regarda.']],
    // A comma form is recovered, with no break behind its tag.
    ['es', 'Marta miró. —Niebla, —dijo Marta. Luego calló.', ['Marta miró.', '—Niebla, —dijo Marta. Luego calló.']],
  ] as const)('reads a %s line over 4000 characters as before: %s', (lang, lead, starts) => {
    const body = lineOf(lead, 4001);
    expect(body).toHaveLength(4001);
    const got = parseChapterStructure(body, casts[lang]).map((p) => body.slice(p.start, p.end));
    expect(got).toHaveLength(starts.length);
    got.forEach((p, i) => expect(p.startsWith(starts[i])).toBe(true));
    if (starts.length === 1) expect(got[0]).toBe(body);
  });

  // The engine reads the text with the voice tags cut, the stage 2 units with them in.
  it('does not count voice tags towards the 4000 characters', () => {
    const bare = lineOf('Claire regarda. — Du brouillard ! dit Claire. Puis rien.', 4000);
    const tagged = bare.replace('— Du', '[sighs] — Du');
    expect(tagged.length).toBeGreaterThan(4000);
    expect(stripAudioTagsKeepingLines(tagged)).toBe(bare);
    const got = parseChapterStructure(tagged, casts.fr).map((p) => tagged.slice(p.start, p.end));
    expect(got.slice(0, 2)).toEqual(['Claire regarda.', '[sighs] — Du brouillard ! dit Claire.']);
  });

  it('breaks a line over 4000 characters inside «…», as before', () => {
    const body = lineOf('Il entra. « Voici. — Oui, — dit Hugo. »', 4001);
    expect(splitEvidencedInteriorTurns(body, casts.fr)).toContain('« Voici.\n— Oui, — dit Hugo.');
  });

  it('does not take a turn that opens with a capital for the tag of the turn before it', () => {
    breaks('es', 'Marta miró. —¡Nada!⏎—Vamos —dijo Diego.');
  });
});
