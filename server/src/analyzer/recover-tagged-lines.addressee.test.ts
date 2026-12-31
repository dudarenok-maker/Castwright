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
    'Entonces, dijo de Vera:',
    'Entonces, dijo a la señora Vera:',
    'Entonces, dijo a don Pedro:',
    'Entonces, dijo a Don Pedro:',
    'Entonces, dijo A Vera:',
    'Entonces, dijo a Vera Holm:',
    'Entonces, dijo el de Vera:',
    'Entonces, dijo la madre de Vera:',
  ])('%s', (tag) => {
    expect(lineAfter('es', tag)).toBe('narrator');
  });

  it.each([
    ['dijo Tomás a Vera:', 'tomas'],
    ['—dijo Tomás a Vera Holm:', 'tomas'],
    ['—dijo a Vera Tomás:', 'tomas'],
    ['—dijo a Vera Holm Tomás:', 'tomas'],
    ['A Vera dijo Tomás:', 'tomas'],
    ['A Vera Holm dijo Tomás:', 'tomas'],
    ['—dijo el viejo Tomás:', 'tomas'],
    ['—dijo con esfuerzo Tomás:', 'tomas'],
  ])('%s', (tag, id) => {
    expect(lineAfter('es', tag)).toBe(id);
  });

  it('keeps a surname that starts with the word', () => {
    const roster = [{ id: 'cruz', name: 'Juan de la Cruz' }];
    expect(lineAfter('es', 'Juan de la Cruz dijo:', roster)).toBe('cruz');
  });
});

describe('German: the person spoken to is not the speaker', () => {
  it.each([
    ...['zu', 'an', 'gegen', 'mit', 'von', 'über', 'nach'].map((w) => `Leise, sagte er ${w} Vera:`),
    'Leise, sagte er zum alten Anton:',
    'Leise, sagte er zur Vera:',
    'Leise, sagte er vom Anton:',
    'Leise, sagte sie leise zu Vera:',
    'Leise, sagte er zu Herrn Berger:',
    'Leise, sagte er zu Frau Vera:',
    'Leise, sagte er zu Vera Holm:',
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
    ['Leise, sagte Frau Vera:', 'vera'],
    ['Herr von Berger sagte:', 'berger'],
    ['Leise, sagte von Berger:', 'berger'],
  ])('%s', (tag, id) => {
    expect(lineAfter('de', tag)).toBe(id);
  });
});

it('German: a conjunction that the cast holds as a name is not the speaker', () => {
  expect(lineAfter('de', 'Und fragte leise:', [{ id: 'und', name: 'Und' }])).toBe('narrator');
});

describe('French: the person spoken to is not the speaker', () => {
  it.each(['Puis, dit à Vera:', 'Puis, dit au vieux Anton:'])('%s', (tag) => {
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

  it('is not kept by the fold', () => {
    expect([...taggedSpeakerIds(sentences, cast, 'es')]).toEqual([]);
  });

  it('is not added by the roster check, nor is a possible surname', () => {
    const body = '—No. Entonces, dijo a Vera:\n—Sí. Entonces, dijo a Vera Holm:';
    expect(validateRosterCoverage(body, [], undefined, 'es').missingSpeakers).toEqual([]);
  });

  it('is not flagged as a speaker without lines', () => {
    const body = '—No. Entonces, dijo a Vera:';
    expect(validateAttributionCoverage(body, cast, [], undefined, 'es').halfStateSpeakers).toEqual([]);
  });

  it('leaves the real speaker to both roster checks', () => {
    const body = 'Zu Vera sagte Anton: „Nein.“';
    expect(validateRosterCoverage(body, [], undefined, 'de').missingSpeakers.map((s) => s.name)).toEqual(['Anton']);
    expect(validateAttributionCoverage(body, cast, [], undefined, 'de').halfStateSpeakers.map((s) => s.id)).toEqual(['anton']);
  });
});

const described = [
  { id: 'diego', name: 'Diego' },
  { id: 'carmen', name: 'Carmen' },
  { id: 'salas', name: 'Bruno Salas' },
  { id: 'weber', name: 'Karl Weber' },
  { id: 'brandt', name: 'Liese Brandt' },
  { id: 'ana', name: 'Ana' },
  { id: 'anton', name: 'Anton' },
];

describe('Spanish: a speaker described with de is still the speaker', () => {
  it.each([
    ['El bueno de Diego dijo:', 'diego'],
    ['La buena de Carmen preguntó:', 'carmen'],
    ['El pobre de Diego murmuró:', 'diego'],
    ['El tonto de Diego gritó:', 'diego'],
    ['—Y el bueno de Diego añadió:', 'diego'],
    ['El señor de Salas dijo:', 'salas'],
  ])('%s', (tag, id) => {
    expect(lineAfter('es', tag, described)).toBe(id);
  });

  it.each([
    'Entonces, dijo a la buena de Carmen:',
    'Entonces, dijo a la señora de Salas:',
    'A la buena de Carmen preguntó:',
    'A la señora de Salas preguntó:',
    'Al bueno de Diego preguntó:',
    'La madre de Ana dijo:',
  ])('%s', (tag) => {
    expect(lineAfter('es', tag, described)).toBe('narrator');
  });
});

describe('German: von inside a cast name is not a word for "to"', () => {
  it.each([
    ['Karl von Weber sagte:', 'weber'],
    ['Liese von Brandt sagte:', 'brandt'],
    ['Zu Karl von Weber sagte Anton:', 'anton'],
  ])('%s', (tag, id) => {
    expect(lineAfter('de', tag, described)).toBe(id);
  });

  it('Leise, sagte er zu Karl von Weber:', () => {
    expect(lineAfter('de', 'Leise, sagte er zu Karl von Weber:', described)).toBe('narrator');
  });
});

const phrased = [
  { id: 'diego', name: 'Diego' },
  { id: 'rosa', name: 'Rosa' },
  { id: 'mateo', name: 'Mateo' },
  { id: 'luc', name: 'Luc' },
  { id: 'salas', name: 'Bruno Salas' },
  { id: 'vera', name: 'Vera Holm' },
  { id: 'otto', name: 'Otto' },
  { id: 'anton', name: 'Anton' },
];

describe('a word for "to" inside an opening phrase does not hide the speaker', () => {
  it.each([
    ['es', 'Al llegar a Madrid Diego dijo:', 'diego'],
    ['es', 'De vuelta a Sevilla Rosa preguntó:', 'rosa'],
    ['es', 'Desde la plaza de Oriente Mateo gritó:', 'mateo'],
    ['fr', 'Arrivé à Paris Luc dit:', 'luc'],
  ])('%s: %s', (language, tag, id) => {
    expect(lineAfter(language, tag, phrased)).toBe(id);
  });

  it.each([
    ['es', 'A Vera Holm dijo:', 'narrator'],
    ['es', 'Entonces, a Elena Salas dijo:', 'narrator'],
    ['de', 'Zu Vera sagte Anton:', 'anton'],
  ])('%s: %s', (language, tag, id) => {
    expect(lineAfter(language, tag, phrased)).toBe(id);
  });

  it('reaches the fold and the attribution check, and adds no unknown name', () => {
    const body = '—No. Al llegar a Madrid Diego dijo:';
    const sentences = [{ id: 1, chapterId: 1, characterId: 'narrator', text: body }];
    expect([...taggedSpeakerIds(sentences, phrased, 'es')]).toEqual(['diego']);
    expect(validateAttributionCoverage(body, phrased, [], undefined, 'es').halfStateSpeakers.map((s) => s.id)).toEqual(['diego']);
    expect(validateRosterCoverage(body, [], undefined, 'es').missingSpeakers).toEqual([]);
  });
});

describe('Spanish: a description built with del', () => {
  it.each([
    ['El bueno del señor Salas dijo:', 'salas'],
    ['El pobre del viejo Mateo murmuró:', 'mateo'],
    ['El bueno del tío Mateo añadió:', 'mateo'],
  ])('%s', (tag, id) => {
    expect(lineAfter('es', tag, phrased)).toBe(id);
  });

  it.each([
    'dijo a la buena del señor Salas:',
    'Dijo al bueno del señor Salas:',
    'El padre del señor Salas dijo:',
  ])('%s', (tag) => {
    expect(lineAfter('es', tag, phrased)).toBe('narrator');
  });
});

describe('a describing word added to the lists', () => {
  it.each([
    ['es', 'El idiota de Diego gritó:', 'diego'],
    ['es', 'El pobrecito de Mateo susurró:', 'mateo'],
    ['es', 'La lista de Rosa replicó:', 'rosa'],
    ['es', 'El loco de Diego exclamó:', 'diego'],
    ['de', 'Dieser Schelm von Otto sagte:', 'otto'],
    ['de', 'Zu dem Narr von Otto sagte Anton:', 'anton'],
  ])('%s: %s', (language, tag, id) => {
    expect(lineAfter(language, tag, phrased)).toBe(id);
  });

  it.each(['sagte er zu diesem Schelm von Otto:', 'Der Bruder von Otto sagte:'])('%s', (tag) => {
    expect(lineAfter('de', tag, phrased)).toBe('narrator');
  });
});

describe('Spanish: de inside a surname is not a word for "to"', () => {
  const full = [
    { id: 'quiroga', name: 'Ramiro Quiroga' },
    { id: 'salvat', name: 'Inés Salvat' },
    { id: 'beltran', name: 'Nora Beltrán' },
  ];
  const surnameOnly = [{ id: 'quiroga', name: 'Quiroga' }];

  it.each([
    ['Don Ramiro de Quiroga dijo:', 'quiroga'],
    ['Inés de Salvat preguntó:', 'salvat'],
    ['Doña Nora de Beltrán respondió:', 'beltran'],
  ])('%s', (tag, id) => {
    expect(lineAfter('es', tag, full)).toBe(id);
  });

  it('steps over a form of address when the cast holds only the surname', () => {
    expect(lineAfter('es', 'Don Ramiro de Quiroga dijo:', surnameOnly)).toBe('quiroga');
  });

  it.each(['dijo a Ramiro de Quiroga:', 'El padre de Quiroga dijo:', 'dijo a don Ramiro de Quiroga:'])('%s', (tag) => {
    expect(lineAfter('es', tag, full)).toBe('narrator');
    expect(lineAfter('es', tag, surnameOnly)).toBe('narrator');
  });
});

describe('a place behind the word for "to" that opens the clause does not hide the speaker', () => {
  const roster = [
    { id: 'lope', name: 'Lope' },
    { id: 'iker', name: 'Iker Zubiri' },
    { id: 'remy', name: 'Rémy' },
    { id: 'salas', name: 'Bruno Salas' },
    { id: 'vera', name: 'Vera Holm' },
    { id: 'anton', name: 'Anton' },
  ];

  it.each([
    ['es', 'A Toledo Lope dijo:', 'lope'],
    ['es', 'De Madrid Iker contestó:', 'iker'],
    ['fr', 'À Paris Rémy dit:', 'remy'],
    ['es', 'A Elena Salas dijo:', 'narrator'],
    ['es', 'A Vera Holm dijo:', 'narrator'],
    ['de', 'Zu Vera sagte Anton:', 'anton'],
  ])('%s: %s', (language, tag, id) => {
    expect(lineAfter(language, tag, roster)).toBe(id);
  });

  it('reaches the fold and the attribution check, and adds no unknown name', () => {
    const body = '—No. A Toledo Lope dijo:';
    const sentences = [{ id: 1, chapterId: 1, characterId: 'narrator', text: body }];
    expect([...taggedSpeakerIds(sentences, roster, 'es')]).toEqual(['lope']);
    expect(validateAttributionCoverage(body, roster, [], undefined, 'es').halfStateSpeakers.map((s) => s.id)).toEqual(['lope']);
    expect(validateRosterCoverage(body, [], undefined, 'es').missingSpeakers).toEqual([]);
  });
});

describe('titles and describing words added to the lists', () => {
  const roster = [
    { id: 'julio', name: 'Julio' },
    { id: 'quiroga', name: 'Quiroga' },
    { id: 'ottmar', name: 'Ottmar' },
  ];

  it.each([
    ['es', 'El granuja de Julio dijo:', 'julio'],
    ['es', 'El marqués de Quiroga exclamó:', 'quiroga'],
    ['de', 'Dieser Kerl von Ottmar rief:', 'ottmar'],
  ])('%s: %s', (language, tag, id) => {
    expect(lineAfter(language, tag, roster)).toBe(id);
  });
});
