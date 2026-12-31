/* #6902 — the person spoken to is not the speaker. */

import { describe, it, expect } from 'vitest';
import { recoverTaggedNarratorLines, taggedSpeakerIds } from './recover-tagged-lines.js';
import { validateAttributionCoverage, validateRosterCoverage } from './roster-coverage.js';

const cast = [
  { id: 'vera', name: 'Vera Holm' },
  { id: 'tomas', name: 'Tomás' },
  { id: 'anton', name: 'Anton' },
  { id: 'berger', name: 'Berger' },
  { id: 'pedro', name: 'Pedro' },
  { id: 'stolz', name: 'Stolz' },
  { id: 'weber', name: 'Karl Weber' },
  { id: 'quiroga', name: 'Ramiro Quiroga' },
];

/** Who gets the line behind a tag that ends in a colon. */
function lineAfter(language: string, tag: string, roster = cast): string {
  const sentences = [
    { id: 1, chapterId: 1, characterId: 'narrator', text: tag },
    { id: 2, chapterId: 1, characterId: 'narrator', text: language === 'de' ? '„Nein.“' : '—No.' },
  ];
  return recoverTaggedNarratorLines(sentences, roster, language).sentences[1].characterId;
}

describe('Spanish: the person spoken to is not the speaker', () => {
  it.each([
    'Entonces, dijo a Vera:',
    'Entonces, dijo al viejo Tomás:',
    'Entonces, dijo para Vera:',
    'Entonces, dijo hacia Vera:',
    'Entonces, dijo con Vera:',
    'Entonces, dijo a la señora Vera:',
    'Entonces, dijo a don Pedro:',
    'Entonces, dijo a Don Pedro:',
    'Entonces, dijo A Vera:',
    'Entonces, dijo a Vera Holm:',
    'A Vera Holm dijo:',
    'Entonces, dijo a Ramiro de Quiroga:',
    '—dijo a Vera cuando Tomás entró:',
  ])('%s', (tag) => {
    expect(lineAfter('es', tag)).toBe('narrator');
  });

  it.each([
    ['dijo Tomás a Vera:', 'tomas'],
    ['—dijo Tomás a Vera Holm:', 'tomas'],
    ['—dijo a Vera Tomás:', 'tomas'],
    ['—dijo a Vera Holm Tomás:', 'tomas'],
    ['A Vera Tomás dijo:', 'tomas'],
    ['A Vera dijo Tomás:', 'tomas'],
    ['A Vera Holm dijo Tomás:', 'tomas'],
    ['—dijo el viejo Tomás:', 'tomas'],
    ['—dijo con esfuerzo Tomás:', 'tomas'],
  ])('%s', (tag, id) => {
    expect(lineAfter('es', tag)).toBe(id);
  });
});

describe('German: the person spoken to is not the speaker', () => {
  it.each([
    ...['zu', 'an', 'gegen', 'mit', 'über', 'nach'].map((w) => `Leise, sagte er ${w} Vera:`),
    'Leise, sagte er zum alten Anton:',
    'Leise, sagte er zur Vera:',
    'Leise, sagte sie leise zu Vera:',
    'Leise, sagte er zu Herrn Berger:',
    'Leise, sagte er zu Frau Vera:',
    'Leise, sagte er zu Vera Holm:',
    'Leise, sagte er zu Karl von Weber:',
    'Zu Vera sagte er:',
    'Leise, sagte er mit Stolz:',
  ])('%s', (tag) => {
    expect(lineAfter('de', tag)).toBe('narrator');
  });

  it.each([
    ['Anton sagte zu Vera:', 'anton'],
    ['Leise, sagte Anton zu Vera:', 'anton'],
    ['Zu Vera sagte Anton:', 'anton'],
    ['Zu Vera Holm sagte Anton:', 'anton'],
    ['Zu Herrn Berger sagte Anton:', 'anton'],
    ['Leise, sagte er zu Vera, und Anton rief:', 'anton'],
    ['Leise, sagte der alte Anton:', 'anton'],
    ['Gegen meinen Berger sagte Anton:', 'anton'],
    ['Zu meinem Berger sagte Anton:', 'anton'],
    ['Zu meiner Vera sagte Anton:', 'anton'],
    ['Leise, sagte Frau Vera:', 'vera'],
  ])('%s', (tag, id) => {
    expect(lineAfter('de', tag)).toBe(id);
  });
});

it('German: a conjunction that the cast holds as a name is not the speaker', () => {
  expect(lineAfter('de', 'Und fragte leise:', [{ id: 'und', name: 'Und' }])).toBe('narrator');
});

describe('French: the person spoken to is not the speaker', () => {
  it.each(['Puis, dit à Vera:', 'Puis, dit au vieux Anton:', 'Puis, dit aux Holm:'])('%s', (tag) => {
    expect(lineAfter('fr', tag)).toBe('narrator');
  });

  it('still finds the speaker', () => {
    expect(lineAfter('fr', 'À Vera dit Anton:')).toBe('anton');
  });
});

describe('a character who is only spoken to', () => {
  const sentences = [
    { id: 1, chapterId: 1, characterId: 'narrator', text: 'Entonces, dijo a Vera:' },
    { id: 2, chapterId: 1, characterId: 'narrator', text: 'A Vera dijo que sí.' },
  ];

  it('is not kept by the fold, and the speaker is', () => {
    expect([...taggedSpeakerIds(sentences, cast, 'es')]).toEqual([]);
    const answered = [{ ...sentences[1], text: 'A Vera dijo Tomás que sí.' }];
    expect([...taggedSpeakerIds(answered, cast, 'es')]).toEqual(['tomas']);
  });

  it('is not added by the roster check, nor is a possible surname', () => {
    const body = '—No. Entonces, dijo a Vera:\n—Sí. Entonces, dijo a Vera Holm:';
    expect(validateRosterCoverage(body, [], undefined, 'es').missingSpeakers).toEqual([]);
  });

  it('is not flagged as a speaker without lines', () => {
    const body = '—No. Entonces, dijo a Vera:';
    expect(validateAttributionCoverage(body, cast, [], undefined, 'es').halfStateSpeakers).toEqual([]);
  });

  it('leaves the real speaker to both roster checks, with the tag as printed', () => {
    const body = 'Leise, sagte zu Vera Anton: „Nein.“';
    const flagged = validateAttributionCoverage(body, cast, [], undefined, 'de').halfStateSpeakers;
    expect(flagged.map((s) => [s.id, s.sampleTag])).toEqual([['anton', ', sagte zu Vera Anton']]);
    const missing = validateRosterCoverage('Zu Vera sagte Anton: „Nein.“', [], undefined, 'de').missingSpeakers;
    expect(missing.map((s) => [s.name, s.sampleTag])).toEqual([['Anton', 'sagte Anton']]);
    const opensTag = validateAttributionCoverage('Zu Vera sagte Anton: „Nein.“', cast, [], undefined, 'de').halfStateSpeakers;
    expect(opensTag.map((s) => [s.id, s.sampleTag])).toEqual([['anton', 'sagte Anton']]);
  });
});

const others = [
  { id: 'diego', name: 'Diego' },
  { id: 'rosa', name: 'Rosa' },
  { id: 'mateo', name: 'Mateo' },
  { id: 'lope', name: 'Lope' },
  { id: 'iker', name: 'Iker Zubiri' },
  { id: 'luc', name: 'Luc' },
  { id: 'remy', name: 'Rémy' },
  { id: 'julio', name: 'Julio' },
  { id: 'salas', name: 'Bruno Salas' },
  { id: 'salvat', name: 'Inés Salvat' },
  { id: 'beltran', name: 'Nora Beltrán' },
  { id: 'quiroga', name: 'Ramiro Quiroga' },
  { id: 'ottmar', name: 'Ottmar' },
  { id: 'weber', name: 'Karl Weber' },
  { id: 'brandt', name: 'Liese Brandt' },
  { id: 'falkenrath', name: 'Falkenrath' },
];

describe('de and von are no words for "to": the speaker stays', () => {
  it.each([
    ['es', 'El bueno de Diego dijo:', 'diego'],
    ['es', '—Y el bueno de Diego añadió:', 'diego'],
    ['es', 'El granuja de Julio dijo:', 'julio'],
    ['es', 'La lista de Rosa replicó:', 'rosa'],
    ['es', 'El señor de Salas dijo:', 'salas'],
    ['es', 'El marqués de Quiroga exclamó:', 'quiroga'],
    ['es', 'El bueno del señor Salas dijo:', 'salas'],
    ['es', 'El pobre del viejo Mateo murmuró:', 'mateo'],
    ['es', 'Don Ramiro de Quiroga dijo:', 'quiroga'],
    ['es', 'Inés de Salvat preguntó:', 'salvat'],
    ['es', 'Doña Nora de Beltrán respondió:', 'beltran'],
    ['de', 'Dieser Kerl von Ottmar rief:', 'ottmar'],
    ['de', 'Dieser Schelm von Ottmar sagte:', 'ottmar'],
    ['de', 'Karl von Weber sagte:', 'weber'],
    ['de', 'Liese von Brandt sagte:', 'brandt'],
    ['de', 'Kuno von Falkenrath sagte:', 'falkenrath'],
    ['de', 'Leise, sagte von Falkenrath:', 'falkenrath'],
  ])('%s: %s', (language, tag, id) => {
    expect(lineAfter(language, tag, others)).toBe(id);
  });

  it('nor when the cast holds only the surname', () => {
    const roster = [{ id: 'quiroga', name: 'Quiroga' }];
    expect(lineAfter('es', 'Don Ramiro de Quiroga dijo:', roster)).toBe('quiroga');
  });

  it('nor in a cast name that holds the word', () => {
    const roster = [{ id: 'cruz', name: 'Juan de la Cruz' }];
    expect(lineAfter('es', 'Juan de la Cruz dijo:', roster)).toBe('cruz');
  });
});

describe('a word for "to" before a possessive or somebody who is not in the cast changes nothing', () => {
  it.each([
    ['es', 'A Toledo Lope dijo:', 'lope'],
    ['es', 'Al llegar a Madrid Diego dijo:', 'diego'],
    ['es', 'De vuelta a Sevilla Rosa preguntó:', 'rosa'],
    ['es', 'Desde la plaza de Oriente Mateo gritó:', 'mateo'],
    ['es', 'De Madrid Iker contestó:', 'iker'],
    ['es', 'A su madre Rosa dijo:', 'rosa'],
    ['fr', 'À Paris Rémy dit:', 'remy'],
    ['fr', 'À sa mère Luc dit:', 'luc'],
    ['de', 'Als er nach Hamburg kam und Ottmar rief:', 'ottmar'],
  ])('%s: %s', (language, tag, id) => {
    expect(lineAfter(language, tag, others)).toBe(id);
  });

  it('does not name a cast member who shares the surname', () => {
    expect(lineAfter('es', 'Entonces, dijo a Elena Salas:', others)).toBe('narrator');
  });

  it('reaches the fold and the attribution check, and adds no unknown name', () => {
    const body = '—No. A Toledo Lope dijo:';
    const sentences = [{ id: 1, chapterId: 1, characterId: 'narrator', text: body }];
    expect([...taggedSpeakerIds(sentences, others, 'es')]).toEqual(['lope']);
    expect(validateAttributionCoverage(body, others, [], undefined, 'es').halfStateSpeakers.map((s) => s.id)).toEqual(['lope']);
    expect(validateRosterCoverage(body, [], undefined, 'es').missingSpeakers).toEqual([]);
  });
});

it('keeps the first speaker of a sentence whose second tag names a person spoken to', () => {
  const sentences = [
    { id: 1, chapterId: 1, characterId: 'narrator', text: '—No.' },
    { id: 2, chapterId: 1, characterId: 'narrator', text: 'Tomás respondió, y a Vera preguntó Anton por qué.' },
  ];
  expect(recoverTaggedNarratorLines(sentences, cast, 'es').sentences[0].characterId).toBe('tomas');
});

describe('a cast name that holds a word for "to" is read as one name', () => {
  // Two names with `zu`: the word alone belongs to neither.
  const named = [
    { id: 'karl', name: 'Karl zu Falkenstein' },
    { id: 'otto', name: 'Otto zu Stein' },
    { id: 'anna', name: 'Anna zur Linden' },
    { id: 'hans', name: 'Hans an der Heiden' },
    { id: 'al', name: 'Al Stone' },
    { id: 'yeung', name: 'Au Yeung' },
    { id: 'clara', name: 'Clara' },
  ];

  it.each([
    ['de', 'Karl zu Falkenstein sagte:', 'karl'],
    ['de', 'Otto zu Stein sagte:', 'otto'],
    ['de', 'Karl zu Falkenstein fragte Clara:', 'karl'],
    ['de', 'Anna zur Linden sagte:', 'anna'],
    ['de', 'Hans an der Heiden sagte:', 'hans'],
    ['es', '—dijo Al Stone:', 'al'],
    ['es', 'Al Stone dijo:', 'al'],
    ['fr', 'Au Yeung dit:', 'yeung'],
  ])('%s: %s', (language, tag, id) => {
    expect(lineAfter(language, tag, named)).toBe(id);
    const sentences = [{ id: 1, chapterId: 1, characterId: 'narrator', text: tag }];
    expect([...taggedSpeakerIds(sentences, named, language)]).toEqual([id]);
    const body = `—No. ${tag}`;
    expect(validateAttributionCoverage(body, named, [], undefined, language).halfStateSpeakers.map((s) => s.id)).toEqual([id]);
  });

  it('nor when only an alias holds the word', () => {
    const roster = [{ id: 'leo', name: 'Leo', aliases: ['Graf zu Stein'] }];
    expect(lineAfter('de', 'Graf zu Stein sagte:', roster)).toBe('leo');
    const flagged = validateAttributionCoverage('Graf zu Stein sagte: „Nein.“', roster, [], undefined, 'de').halfStateSpeakers;
    expect(flagged.map((s) => s.id)).toEqual(['leo']);
  });

  it('but not across two names or inside a longer word', () => {
    const roster = [
      { id: 'li', name: 'Li Zu' },
      { id: 'stein', name: 'Stein' },
      { id: 'karl', name: 'Karl zu Steinbach' },
    ];
    expect(lineAfter('de', 'Leise, sagte er zu Stein:', roster)).toBe('narrator');
  });

  it('nor does the roster check report the person asked', () => {
    const body = '„Nein.“ Karl zu Falkenstein fragte Clara: „Ja?“';
    expect(validateRosterCoverage(body, ['Karl zu Falkenstein'], undefined, 'de').missingSpeakers).toEqual([]);
  });
});

describe('the words before a full stop or a paragraph break say nothing about the next name', () => {
  it.each([
    ['es', 'Se lo contó al doctor. Pedro preguntó:', 'pedro'],
    ['es', 'Entonces, dijo al Sr. Pedro:', 'narrator'],
    ['de', 'Er wandte sich an die Tante. Anton fragte Vera:', 'anton'],
    ['de', 'Er hörte ihm zu\n\nAnton sagte:', 'anton'],
    ['de', 'Er ging zu Vera\r\n\r\nVera sagte:', 'vera'],
  ])('%s: %j', (language, tag, id) => {
    expect(lineAfter(language, tag)).toBe(id);
  });

  it.each(['zu der Alten.', 'zu der Alten', 'nach'])('the roster check still reports the speaker after "%s"', (end) => {
    const body = `»Nein.« Er ging ${end}\n\nKonrad sagte: »Ja.«`;
    expect(validateRosterCoverage(body, [], undefined, 'de').missingSpeakers.map((s) => s.name)).toEqual(['Konrad']);
  });
});
