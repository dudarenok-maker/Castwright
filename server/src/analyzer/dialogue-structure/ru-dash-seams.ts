import type { NameIndex } from './name-matcher.js';
import { hasStem } from './verb-stems.js';
import { AUDIO_TAG_RUN } from '../../parsers/audio-tags.js';

/* #6593 — where speech and the author's words meet inside a Russian line. A dash behind
   a punctuation mark mostly switches between the two; one behind a bare word never does.
   Which words the author uses is an open set (hundreds of verbs), so a piece is read by
   its grammar: a finite verb, mostly past tense, near its start. In doubt it stays
   speech. Pure. */

export interface RuPiece {
  kind: 'speech' | 'tag';
  start: number;
  end: number;
  /** On a tag: `listed` holds a verb of the language table behind the classic opening, and
      names its speaker as it always did. `subject` is any other verb with a cast name as
      its subject right behind it. `describes` names nobody. */
  names?: 'listed' | 'subject' | 'describes';
}

/* A mark, closing quotes behind it, then a dash. */
const SEAM_RE = /([,;:.!?…])([»"”’)\]]*)\s*(?:&mdash;|&ndash;|—|–|(?<=\s)--?|--?(?=\s))\s*/gu;

/* The marks a tag that names its speaker opens behind. */
const CLASSIC_MARK_RE = /(?:[,!?…]|\.{3})[»"”’)\]]*$/u;

/* The importer's tags are no words of the line. */
const IMPORTER_TAGS_RE = new RegExp(`(?=\\[)${AUDIO_TAG_RUN}`, 'giu');

const words = (list: string): Set<string> => new Set(list.split(' '));

/* Words that end like a past form (-л, -ла, -ло, -ли) and are none. */
const NOT_PAST = words(
  'или если ли нежели вдали издали мысли земли цели роли соли боли пули нули рули капли петли туфли рубли корабли недели постели модели отели щели ели ' +
    'сила школа скала игла мгла смола дела тела стола угла посла козла осла орла узла пола зала бала вала котла ствола стекла кресла масла числа журнала сигнала металла канала материала подвала вокзала генерала стрела акула пчела могила кобыла кукла метла формула жила юла хула ' +
    'дело тело зеркало начало мыло масло стекло горло одеяло число кресло весло крыло жало сало мало немало около тепло светло зло весело кисло уныло вяло смело умело мило ' +
    'стол пол угол посол осёл козёл козел котёл котел орёл орел узел журнал сигнал металл канал материал подвал вокзал генерал капитал идеал скандал финал интервал провал обвал привал зал бал вал шквал кинжал трибунал персонал футбол протокол ствол укол раскол чехол символ престол дьявол нахал отдел предел удел пробел обстрел прицел тыл мел',
);
/* Past forms without -л. */
const PAST_NO_L_RE =
  /^(?:(?:при|про|пре|по|у|вы|за|от|до|раз|рас|под|с|в|пере|из|на|об|о|воз){0,2}(?:нёс|нес|скрёб|скреб|грёб|греб|вёз|вез|полз|лез|тёк|влёк|влек|мог|лёг|лег|мер|молк|рёк|рек|жёг|жег|тер|тёр|пер|пёр)|(?:за|при|у)тих|(?:воз|про|по|при|с)ник|исчез|(?:при|от)вык|погиб|(?:до|на|за|по)стиг|(?:о)?(?:слеп|глох|сип|хрип)|замёрз|замерз|промок)$/u;
const PLURAL_NOUN_RE = /[ияа]тели$/u;
const BE = words('был была было были');

function isPast(word: string): boolean {
  if (/(?:л[аои]сь|лся|[бгзкрсх]ся)$/u.test(word)) return true;
  if (NOT_PAST.has(word) || PLURAL_NOUN_RE.test(word) || word.length < 3) return false;
  return /[аяоуыиеё]л$|л[аои]$/u.test(word) || PAST_NO_L_RE.test(word);
}

/* A present form counts only with its subject right behind it: nouns end alike. */
const PRESENT_3RD_RE = /(?:[её]т|ит|[уюая]т)(?:ся)?$/u;
const PRESENT_1ST_RE = /[ую](?:сь)?$/u;

/* What opens a clause of the speech itself. The loose ones also open an adverb phrase of
   the author's (`как можно тише спросил он`). */
const LOOSE_OPENERS = words('как так все всё словно будто');
const SPEECH_OPENERS = words(
  'а но да или либо что чтобы кто это этот эта эти то тот та те так такой такая такие как словно будто если раз потому поэтому значит ведь вот ну все всё вся весь там где куда когда пока хотя хоть даже нет можно надо нужно который которая которое которые иначе лучше зато',
);
const RELATIVE_RE = /^\s*(?:(?:в|во|о|об|на|с|со|из|от|к|ко|за|у|по|для|до|над|под)\s+)?(?:что|чего|чему|чем|кто|кого|кому|кем|ком|котор\p{L}+|где|куда|откуда|когда|пока|как|сколько|чей|чья|чьё|чьи|если)(?!\p{L})/iu;
const WHICH_RE = /^(?:\p{L}{1,3}\s+)?котор/iu;
const TO_THE_LISTENER = words(
  'ты тебя тебе тобой тобою вы вас вам вами твой твоя твоё твое твои твоего твоей твоих твоим твою ваш ваша ваше ваши вашего вашей ваших вашим вашу',
);
const PRONOUN_SUBJECTS = words('он она они я');

/* A neuter form behind a comma is mostly a predicate of the speech (`, — утонуло`); of these
   the speech itself is the subject. */
const HEARD = words('вырвалось раздалось послышалось прозвучало донеслось слышалось');

const SUBJECT_REACH = 300;

/** Whether the speech so far is a subject with a relative clause and no predicate (`Тот,
    кто это придумал,`), so that a verb behind the dash is its own. Only its end is read: a
    damaged book can hold a chapter in one line. */
function awaitsPredicate(speech: string): boolean {
  const clauses = /[^.!?…]*$/u.exec(speech.slice(-SUBJECT_REACH))![0].split(/[,;:—–]/u);
  const head = clauses.slice(0, -1).join(' ').toLowerCase().match(/\p{L}+/gu) ?? [];
  if (!head.length || !RELATIVE_RE.test(clauses.at(-1)!)) return false;
  return !head.some(
    (w) => isPast(w) || /^(?:я|ты|мы|вы|он|она|они)$/u.test(w) || /(?:ю|[её]шь|ишь|[её]т|ит|[ую]т|[ая]т|те)$/u.test(w),
  );
}

interface Word {
  text: string;
  lower: string;
  start: number;
  end: number;
}
const wordsOf = (text: string): Word[] =>
  [...text.matchAll(/\p{L}+(?:-\p{L}+)*/gu)].map((m) => ({
    text: m[0],
    lower: m[0].toLowerCase(),
    start: m.index,
    end: m.index + m[0].length,
  }));
const isCapital = (w: Word | undefined): boolean => w !== undefined && /^\p{Lu}/u.test(w.text);

/* How far behind the dash the author's verb may stand. */
const VERB_REACH = 9;

/* Adverb phrases made of words that open a clause elsewhere. */
const ADVERB_PHRASE_RE =
  /^(?:как ни в ч[её]м не бывало|как (?:всегда|обычно|прежде|можно|эхо)|что (?:было|есть) (?:сил\p{L}*|мочи)|в котор\p{L}+ (?:уже )?раз|раз десять|то и дело|то ли|как бы|так же|тут же|вс[её] (?:ещё|еще|так же|тем же|с тем же|с той же))(?!\p{L})/u;

/* What can open an adverb phrase in front of the author's verb (`даже не обернувшись,
   сказал`), unless it stands directly before that verb (`как сказал лесник`). */
const PHRASE_OPENERS = words('даже словно будто как так всё все вся весь чтобы');
/* `как мне сказал лесник`: the speech quotes somebody. */
const AS_SAID_RE = /^как(?:\s+(?:и|мне|тебе|ему|ей|нам|вам|им|уже|потом|тогда|раньше|вчера|сегодня|верно|правильно))*$/iu;
/* Conjunctions a clause of the speech opens with, besides the relative ones. */
const CLAUSE_OPENERS = words('раз потому поэтому хотя иначе зато');
/* A name in one of these cases is no subject; the cast list decides where it can. */
const OBLIQUE_NAME_RE = /(?:[уюые]|ом|ем|ами|ями)$/u;

/** The index of a verb of saying with its subject right behind it (`сказала Вера`,
    `ответил он`) in the first sentence of a piece, or -1. */
function saidAt(sentence: string, toks: Word[], isSaying: (word: string) => boolean, index: NameIndex): number {
  return toks.findIndex((verb, i) => {
    const subject = toks[i + 1];
    if (!subject || subject.end > sentence.length || isCapital(verb) || !isSaying(verb.lower)) return false;
    if (!/^\s+$/u.test(sentence.slice(verb.end, subject.start))) return false;
    const pronoun = PRONOUN_SUBJECTS.has(subject.lower);
    if (!pronoun && !(isCapital(subject) && isNominative(subject, index))) return false;
    const before = toks[i - 1]?.lower ?? '';
    if (!isPast(verb.lower) && !PRESENT_3RD_RE.test(verb.lower) && subject.lower !== 'я') return false;
    if ((SPEECH_OPENERS.has(before) && !/^(?:так|вс[её])$/u.test(before)) || PRONOUN_SUBJECTS.has(before) || /^(?:ты|вы|мы)$/u.test(before)) return false;
    const clause = sentence.slice(sentence.lastIndexOf(',', verb.start) + 1, verb.start).trim();
    if (/^как(?!\p{L})/u.test(clause)) return !AS_SAID_RE.test(clause);
    return (
      ADVERB_PHRASE_RE.test(clause) || !(RELATIVE_RE.test(clause) || CLAUSE_OPENERS.has(wordsOf(clause)[0]?.lower))
    );
  });
}

function isNominative(name: Word, index: NameIndex): boolean {
  const inCast = index.stems.has(index.conventions.nameStemmer(name.lower));
  return inCast ? namesCastMember(name, index) : !OBLIQUE_NAME_RE.test(name.lower);
}

/** The index of the author's verb among the words of a piece that opens in lower case.
    Behind `!` or `?` only the first word can show the piece to be speech that goes on. */
function verbAt(piece: string, toks: Word[], loud: boolean, listed: (word: string) => boolean): number {
  const phrase = ADVERB_PHRASE_RE.exec(piece)?.[0].length ?? 0;
  for (let i = 0; i < Math.min(toks.length, VERB_REACH); i++) {
    const { lower } = toks[i];
    if (isCapital(toks[i])) continue;
    if (SPEECH_OPENERS.has(lower) && toks[i].start >= phrase && (i === 0 || !loud)) return -1;
    if ((isPast(lower) && !BE.has(lower)) || listed(lower)) return i;
    const next = toks[i + 1];
    if (PRESENT_3RD_RE.test(lower) && next && /^(?:он|она|они)$/u.test(next.lower)) return i;
    if (PRESENT_1ST_RE.test(lower) && next?.lower === 'я') return i;
  }
  return -1;
}

export function ruDialoguePieces(
  line: string,
  openLen: number,
  index: NameIndex,
  /** Whether a word is a verb of saying, in any form (`спрашивает`). */
  isTagVerb: (word: string) => boolean,
): RuPiece[] {
  const text = line.replace(IMPORTER_TAGS_RE, (tags) => ' '.repeat(tags.length));
  const { speechVerbStems, beatVerbStems } = index.conventions;
  const listedStems = [...speechVerbStems, ...beatVerbStems];
  const seams = [...text.matchAll(SEAM_RE)]
    .filter((m) => m.index >= openLen)
    .map((m) => ({
      mark: m[1],
      sentenceEnd: /[.!?…]/u.test(m[1]),
      at: m.index + m[1].length + m[2].length,
      from: m.index + m[0].length,
    }));

  const isSaying = (word: string) => isTagVerb(word) || hasStem(word, listedStems, index);

  const saysNext = (toks: Word[], i: number) =>
    toks[i] !== undefined && isPast(toks[i].lower) && isSaying(toks[i].lower);
  /** `даже не обернувшись, сказал старик`: a verb of saying opens the clause behind the phrase. */
  const phraseThenSaying = (sentence: string, toks: Word[]): boolean => {
    if (!PHRASE_OPENERS.has(toks[0].lower)) return false;
    const verb = toks.findIndex(
      (w, k) =>
        PRONOUN_SUBJECTS.has(w.lower) ||
        isCapital(w) ||
        (saysNext(toks, k) && /,\s*$/u.test(sentence.slice(0, w.start))),
    );
    return verb > 0 && saysNext(toks, verb);
  };

  /** What the piece behind seam `i` is, read as the author's words; null keeps it speech. */
  const authorPiece = (i: number, capitals: boolean): RuPiece['names'] | null => {
    const seam = seams[i];
    const next = seams[i + 1];
    const piece = text.slice(seam.from, next?.at ?? text.length);
    const toks = wordsOf(piece);
    if (!toks.length || seam.mark === ':') return null;
    const introduces = next?.mark === ':';
    const sentence = /^[^.!?…]*/u.exec(piece)![0];
    if (isCapital(toks[0]) && /^\p{Lu}/u.test(piece)) {
      if (toks.some((w) => TO_THE_LISTENER.has(w.lower))) return null;
      if ((seam.sentenceEnd && !capitals) || /[?!][»"”’)\]]*\s*$/u.test(piece)) return null;
      const verb = toks.some(
        (w, k) =>
          (k === 0 || !isCapital(w)) && isPast(w.lower) && (seam.sentenceEnd || w.start < sentence.length),
      );
      return verb ? 'describes' : null;
    }

    /* A verb of saying with its subject is the tag, whatever else the sentence holds
       (`— даже не обернувшись, сказал Егор`, `— спросил Егор, но … не до тебя, мол`). */
    const saidBy = saidAt(sentence, toks, isSaying, index) >= 0;
    if (!saidBy && toks.some((w) => w.start < sentence.length && TO_THE_LISTENER.has(w.lower))) return null;
    /* `— Лодка, — о которой говорил лесник, — утонула` */
    if (!saidBy && WHICH_RE.test(piece) && !ADVERB_PHRASE_RE.test(piece)) return null;
    /* The opening that has always named a speaker, wherever the piece holds its verb. */
    const listed = CLASSIC_MARK_RE.test(text.slice(Math.max(0, seam.at - 9), seam.at)) && hasStem(piece, listedStems, index);
    const first = toks[0].lower;
    const phrased = phraseThenSaying(sentence, toks);
    const opensSpeech =
      SPEECH_OPENERS.has(first) &&
      !ADVERB_PHRASE_RE.test(piece) &&
      !(seam.sentenceEnd && (LOOSE_OPENERS.has(first) || (/^т(?:от|а|е)$/u.test(first) && saysNext(toks, 1)))) &&
      !phrased;
    if (listed && (saidBy || !opensSpeech) && hasStem(sentence, listedStems, index)) return 'listed';
    /* The author hardly ever asks or cries out (`— Как? — уже ушли?`), except what somebody
       in the scene thinks, behind a colon. */
    if (/^[^.!?…:]*[?!]+[»"”’)\]]*\s*$/u.test(piece)) return null;
    if (introduces && toks.some((w) => isPast(w.lower) || isTagVerb(w.lower)))
      return listed ? 'listed' : 'describes';
    const verb = verbAt(piece, toks, /[!?]/u.test(seam.mark), isTagVerb);
    if (saidBy) return namesItsSubject(piece, toks, 0, index) ? 'subject' : 'describes';
    if (phrased) return 'describes';
    if (verb < 0 || first === 'и') return null;
    if (beginsAgain(text.slice(Math.max(openLen, seam.at - SUBJECT_REACH), seam.at), toks)) return null;
    if (!seam.sentenceEnd) {
      const closed = next?.mark === ',';
      const neuter = /ло(?:сь)?$/u.test(toks[verb].lower) && !HEARD.has(toks[verb].lower);
      const after = toks[verb + 1];
      const subject = after && (PRONOUN_SUBJECTS.has(after.lower) || isCapital(after));
      if (!subject && !isTagVerb(toks[verb].lower) && awaitsPredicate(text.slice(openLen, seam.at - 1)))
        return null;
      /* `Это наш лесник, — он приехал вчера` is as well one speech. */
      const pronoun = toks.slice(0, verb).some((w) => PRONOUN_SUBJECTS.has(w.lower));
      if (!closed && (neuter || pronoun)) return null;
    }
    if (listed) return 'listed';
    return namesItsSubject(piece, toks, verb, index) ? 'subject' : 'describes';
  };

  /** Who the piece behind seam `i` says is speaking, when it opens as a tag does: in lower
      case, with a verb of saying that has its subject behind it, or that stands after four
      words at most (`тихо и грустно сказала соседка`). */
  const sayingClause = (i: number): 'pronoun' | 'name' | 'other' | null => {
    const seam = seams[i];
    const piece = text.slice(seam.from, seams[i + 1]?.at ?? text.length);
    if (!/^\p{Ll}/u.test(piece) || !authorPiece(i, false)) return null;
    const toks = wordsOf(piece);
    const said = saidAt(/^[^.!?…]*/u.exec(piece)![0], toks, isSaying, index);
    const verb = said >= 0 ? said : verbAt(piece, toks, /[!?]/u.test(seam.mark), isTagVerb);
    if (verb < 0 || (said < 0 && verb > 4) || toks.slice(0, verb).some((w) => PRONOUN_SUBJECTS.has(w.lower))) return null;
    if (!isSaying(toks[verb].lower)) return null;
    const subject = toks[verb + 1];
    if (subject && PRONOUN_SUBJECTS.has(subject.lower)) return 'pronoun';
    /* `сказала Вера`, `сказала тётя Вера` */
    return toks.slice(verb + 1, verb + 3).some((w) => namesCastMember(w, index)) ? 'name' : 'other';
  };

  /** Whether the piece behind seam `i`, read as the author's, was speech after all, now that
      `saying` follows it. A verb of saying is mostly the author's own, so a piece that holds
      one gives way only to a cast name, and only with no subject in it (`— Я… — добавила
      соли, — сказала Элли.`). A bare verb always does. */
  const wasSpeech = (i: number, names: RuPiece['names'], saying: ReturnType<typeof sayingClause>): boolean => {
    if (!saying) return false;
    const toks = wordsOf(text.slice(seams[i].from, seams[i + 1].at));
    if (toks.length === 1) return true;
    if (names !== 'listed' && !toks.some((w) => isTagVerb(w.lower))) return saying !== 'other';
    return saying === 'name' && !toks.some((w) => isCapital(w) || PRONOUN_SUBJECTS.has(w.lower));
  };

  const read = (capitals: boolean): { pieces: RuPiece[]; undecided: number } => {
    const pieces: RuPiece[] = [];
    let undecided = 0;
    let state: RuPiece['kind'] = 'speech';
    let names: RuPiece['names'];
    let start = openLen;
    let insideSentence = false;
    let opened = 0;
    const push = (end: number) => {
      if (end > start) pieces.push({ kind: state, start, end, ...(names ? { names } : {}) });
      start = end;
    };
    seams.forEach((seam, i) => {
      if (state === 'tag') {
        const saying = sayingClause(i);
        /* `— Снег! — просияла Вера, — сказала она`: both are the author's. */
        if (saying === 'pronoun' && names === 'subject') return;
        const reread = wasSpeech(opened, names, saying);
        if (!reread) {
          /* A comma closes only what opened inside a sentence (`, — сказал он, — а потом`). */
          if (!seam.sentenceEnd && seam.mark !== ':' && !insideSentence) return;
          push(seam.at);
        } else {
          start = pieces.pop()?.start ?? openLen;
          if (seams[opened].sentenceEnd) undecided++;
        }
        state = 'speech';
        names = undefined;
        if (!reread) return;
      }
      const found = authorPiece(i, capitals);
      if (!found) {
        if (seam.sentenceEnd) undecided++;
        return;
      }
      push(seam.at);
      state = 'tag';
      names = found;
      opened = i;
      insideSentence = !seam.sentenceEnd || !/^\p{Lu}/u.test(text.slice(seam.from));
    });
    push(text.length);
    return { pieces, undecided };
  };

  const whole = read(true);
  /* Turns run together in one line (a damaged book): `— Он уехал.` is then as well an
     answer, and only the pieces in lower case are the author's for sure. */
  return whole.undecided > 1 ? read(false).pieces : whole.pieces;
}

/** `Он… — он утонул`: the piece opens with all the words of the sentence broken off before it. */
function beginsAgain(speech: string, toks: Word[]): boolean {
  if (!/(?:,|…|\.\.)$/u.test(speech)) return false;
  const broken = wordsOf(/[^.!?…]*$/u.exec(speech.replace(/[.…,]+$/u, ''))![0]);
  return broken.length > 0 && broken.every((w, i) => w.lower === toks[i]?.lower);
}

/* What may follow the subject: nothing that could be the subject itself, with the name
   its object (`обнял Элли лесник`). */
const AFTER_SUBJECT_RE =
  /^(?:\s*$|\s*[,.;:!?…]|\s+(?:и|с|со|в|во|на|из|от|к|ко|не|за|под|над|по|у|без|при|через|перед|после|так)(?!\p{L}))/u;

/** A cast name as the cast list spells it, so in the nominative. */
function namesCastMember(word: Word | undefined, index: NameIndex): boolean {
  if (!word || !isCapital(word)) return false;
  const id = index.stems.get(index.conventions.nameStemmer(word.lower));
  return id !== undefined && index.ownWords.get(id)?.has(word.lower) === true;
}

/** `обрадовалась Надя`: the verb opens the piece and a cast name in the nominative stands
    right behind it. A name that does not decline (`Элли`) reads as the object as well,
    so there the verb must be a reflexive one, which takes none. */
function namesItsSubject(piece: string, toks: Word[], verb: number, index: NameIndex): boolean {
  const name = toks[verb + 1];
  if (verb !== 0 || !isCapital(name)) return false;
  if (!/^\s+$/u.test(piece.slice(toks[verb].end, name.start))) return false;
  if (!namesCastMember(name, index)) return false;
  const reflexive = /(?:ся|сь)$/u.test(toks[verb].lower);
  const feminineVerb = /ла$/u.test(toks[verb].lower);
  const declines = /[ая]$/u.test(name.lower) || (/[^аеёиоуыэюя]$/u.test(name.lower) && !feminineVerb);
  if (!reflexive && !declines) return false;
  return AFTER_SUBJECT_RE.test(piece.slice(name.end));
}
