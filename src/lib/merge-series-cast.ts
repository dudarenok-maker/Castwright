/* Merge an anchor book's cast with the full casts of its series-mates into
   ONE deduped candidate list for the "Rebaseline the series" modal (plan 108
   follow-up). Without this the modal only ever sees a single representative
   book's cast — a character introduced in a later volume is invisible, and
   the principal-cast default reflects one book's line counts, not the series'.

   One row is what one approve writes. The approve sends the row's first
   character to `voice-override-linked`, which writes every row that is the same
   person as THAT one, so a row holds the characters `samePerson` (plan 317
   part 4) finds for its first one, and nobody only a third row ties to it. Two
   rows the user keeps apart ("Not the same character", "Don't reuse") never
   share a row, also when both are the same person as a third.

   The anchor is authoritative: anchor entries are first in the node list, so
   an anchor row's identity fields (name, colour, role) and id win, and for the
   open book that id still matches redux. Line counts are summed across the
   whole series. An already-designed Qwen voice on any member is carried onto
   the representative so the modal's skip-already-approved logic fires even when
   the anchor book hasn't been rebaselined yet. Inputs are never mutated.

   #6604 — marks tell the modal what it can do with the carried voice. "Its own
   book" is the book of the row's first character:
     - `someWithoutVoice`: every book that has a Qwen voice has the same one, it
       is not a clone, and some book has none. A book on a voice of another
       engine is one that has none: approving replaces that voice.
     - `voicesDifferNoneHere`: the books have different voices and its own book
       has none, so the carried one is offered but not ticked.
     - `clonedNoneHere`: the voice is a clone of a book that is not the opened
       one. A clone is never offered: a designed voice is carried instead, if any.
     - `linkedVoiceOnly`: the only voice reaches a row through its link, from a
       row that does not hold it, so the server would refuse it. #7100 - a design of another language
       that a member only reads through its link, and does not play, is no voice of that member: it
       counts as one without a Qwen voice (`lentForeignDesign`).
     - `linkedOtherLanguage`: with `linkedVoiceOnly`, the voice's book is listed, in another language.
     - `keepsClone`: the opened book has a clone for the character, which no
       approve replaces.
     - `alsoReaches`: characters on other rows whose voice the approve would change too.
     - `designReaches`: those whose voice a new design for the row changes, at once: it writes
       the file they play. The window designs nothing for either kind of row on its own.
     - `members`: the characters the row stands for, its first one first.
     - `linkedFollow`, `linkedFollowNewDesign`: #7100 - characters, on this row or any other, that a
       design leaves out for their language and that play another voice afterwards all the same,
       through their link. One list for the carried voice and one for a new design, which can be for
       other books, and which leaves the old voice with some of them.

   #7053 - a design speaks one language: its own book's, or for a book with none, that of the other
   rows on the voice (`languagesOf`). It is carried only to a row of that language, and books of
   another one, which the save of a design leaves as they are, count in none of the marks.
   `designLanguages` says which the carried design is for. Every other voice is for every book.

   #6604 — every row gets a `rowKey`. Two rows kept apart can share an `id`, so
   the window tells rows apart by the key; requests still use the `id`. */

import type { Character } from './types';
import { declines, markedDifferent, nameKeysOf, samePerson, type PersonSide } from './same-person';
import { asRejoining, borrowsVoiceLink, hasSlot } from './voice-status';
import { withoutBorrowedVoice } from './saved-voices';

/* #6243: whether a row borrowed its link is decided among its own book's rows. */
function writeKey(c: Character, bookCast: Character[]): string {
  return borrowsVoiceLink(asRejoining(c), bookCast) ? c.id : (c.voiceId ?? c.id);
}

/** The name of the Qwen voice a row plays, its own or one filled in from its link. The old
    singular pick counts, as it does for `hasSlot`. */
export function qwenVoiceName(c: Character): string | undefined {
  const old = (c as { overrideTtsVoice?: { engine?: string; name?: string } | null })
    .overrideTtsVoice;
  return c.overrideTtsVoices?.qwen?.name ?? (old?.engine === 'qwen' ? old.name : undefined);
}

/** Does the row hold a clone, on any engine? The server never replaces one. */
export const hasClone = (c: Character): boolean =>
  Object.values(c.overrideTtsVoices ?? {}).some((slot) => slot?.provenance === 'cloned');

/* A design: a Qwen voice that is neither a My voice nor a clone. */
const isDesigned = (c: Character): boolean =>
  hasSlot(c) && !c.overrideTtsVoices?.qwen?.libraryUuid && !hasClone(c);

/* The server's `stateLanguage`: the primary subtag, or none. */
const primaryLanguage = (tag: string | undefined): string | undefined =>
  tag?.trim().toLowerCase().split('-')[0] || undefined;

/** #7053 - may the voice `c` has in a book of `voiceLanguage` be used in a book of
    `bookLanguage`? A design speaks one language; a book with none set differs from no other.
    Every other voice is not made for a language. */
export function voiceAllowedInBook(
  c: Character,
  voiceLanguage: string | undefined,
  bookLanguage: string | undefined,
): boolean {
  return !isDesigned(c) || sameLanguage(voiceLanguage, bookLanguage);
}

/** #7053 - may a design for `languages` be used in a book of `bookLanguage`? */
export function inLanguages(bookLanguage: string | undefined, languages?: string[]): boolean {
  const language = primaryLanguage(bookLanguage);
  return !language || !languages?.length || languages.includes(language);
}

/* A book with no language set differs from no other. */
export function sameLanguage(a: string | undefined, b: string | undefined): boolean {
  const from = primaryLanguage(a);
  const to = primaryLanguage(b);
  return !from || !to || from === to;
}

interface Node extends PersonSide {
  /** The character as the window got it, with what it takes from its link filled in. */
  c: Character;
  /** `row` is the character as its book holds it: what the server decides by. */
  row: Character;
  /** Home book of this entry — anchor rows use `anchorBookId`, siblings carry
      `sourceBookId` (stamped by GET /series-cast). Empty when unknown (tests /
      a book outside any series); the notLinkedTo guard simply can't fire then. */
  bookId: string;
  /** The language of that book, when it sets one. */
  language: string | undefined;
  /** The row only borrows its link, so a design first moves it off that voice. */
  borrows: boolean;
}

/* The row plays the file of its uuid or link id: a design's, not a My voice or a clone. With no
   voice of its own it can still do so, through its link. */
const playsDesign = ({ c }: Node): boolean => isDesigned(c);

/* #7053 - the languages the design of `n` speaks, as far as they can be told: its own book's, else
   those of the other rows that hold the voice themselves, as one that reads it through its link
   says nothing of the language. As the server's `booksApartFromDesign` has it. */
function languagesOf(n: Node, all: Node[]): string[] {
  const own = primaryLanguage(n.language);
  if (own) return [own];
  const name = qwenVoiceName(n.c);
  return all.flatMap((m) =>
    isDesigned(m.row) && qwenVoiceName(m.row) === name ? (primaryLanguage(m.language) ?? []) : [],
  );
}

/* Does `n` have a design that no book of `language` may use: every row that holds it is of another? */
function heldInOtherLanguages(n: Node, language: string | undefined, all: Node[]): boolean {
  const name = qwenVoiceName(n.c);
  const holders = all.filter((n) => hasSlot(n.row) && qwenVoiceName(n.row) === name);
  const apart = holders.every((h) => {
    const languages = languagesOf(h, all);
    return languages.length > 0 && !languages.some((l) => voiceAllowedInBook(n.c, l, language));
  });
  return holders.length > 0 && apart;
}

/* #7100 - does `n` only read its Qwen voice through its link? One that plays it (`qwen`) keeps it,
   as one that holds it does. */
const onlyReads = (n: Node): boolean => !hasSlot(n.row) && n.c.ttsEngine !== 'qwen';

/* #7100 - the design `n` only reads through its link and may not have. */
function lentForeignDesign(n: Node, all: Node[]): string | undefined {
  if (!onlyReads(n) || !isDesigned(n.c)) return;
  return heldInOtherLanguages(n, n.language, all) ? qwenVoiceName(n.c) : undefined;
}

/* A copy of `c` without its Qwen voice. */
function withoutQwen(c: Character): Character {
  const { qwen: _qwen, ...others } = c.overrideTtsVoices ?? {};
  const next = { ...c, voiceUuid: undefined, overrideTtsVoices: others };
  delete (next as { overrideTtsVoice?: unknown }).overrideTtsVoice;
  return next;
}

/* #6604 — the voice and the marks of one row. `nodes` are its members, the first one its own. */
function carryVoice(
  rep: Character,
  members: Node[],
  hasVoice: (n: Node) => boolean,
  anchorBookId: string,
  all: Node[],
): void {
  let nodes = members;
  let [first] = nodes;
  if (nodes.some((n) => n.bookId === first.bookId && hasClone(n.c))) {
    if (first.bookId === anchorBookId) rep.keepsClone = true;
    else rep.clonedNoneHere = true;
    return;
  }
  /* #7100 - the rows that only read that design count as rows without a voice. */
  const without = new Set<Node>();
  const firstForeign = lentForeignDesign(first, all);
  nodes = nodes.map((n) => {
    /* Who reads the first one's foreign design goes without it too. */
    const foreign = lentForeignDesign(n, all) ?? firstForeign;
    if (!foreign || !onlyReads(n) || qwenVoiceName(n.c) !== foreign) return n;
    const bare = { ...n, c: withoutQwen(n.c) };
    without.add(bare);
    return bare;
  });
  [first] = nodes;
  if (firstForeign) Object.assign(rep, withoutQwen(rep));
  const speaks = (n: Node) => !without.has(n) && hasVoice(n);

  /* #7053 - the voices this row may be given. */
  const allowed = nodes.filter((n) => {
    const languages = languagesOf(n, all);
    return !languages.length || languages.some((l) => voiceAllowedInBook(n.c, l, first.language));
  });
  if (!allowed.some((n) => qwenVoiceName(n.c))) return;

  /* A name is a clone's when any row that has it says so. */
  const cloned = new Set(
    nodes
      .filter((n) => n.c.overrideTtsVoices?.qwen?.provenance === 'cloned')
      .map((n) => qwenVoiceName(n.c)),
  );
  /* The server takes a voice for a row without one only from a row that holds it itself. */
  const offerable = allowed.filter((n) => {
    const name = qwenVoiceName(n.row);
    return !!name && !cloned.has(name) && !hasClone(n.row);
  });
  const noneHere = !speaks(first);
  const linkOnly = () => {
    rep.linkedVoiceOnly = true;
    const reader = nodes.find((n) => qwenVoiceName(n.c) === qwenVoiceName(rep));
    if (reader && heldInOtherLanguages(reader, first.language, all)) rep.linkedOtherLanguage = true;
  };

  if (!hasSlot(rep)) {
    const from = offerable[0] ?? allowed.find((n) => qwenVoiceName(n.c))!;
    const slot = from.c.overrideTtsVoices?.qwen ?? { name: qwenVoiceName(from.c)! };
    rep.overrideTtsVoices = { ...rep.overrideTtsVoices, qwen: { ...slot } };
    if (from.c.ttsEngine) rep.ttsEngine = from.c.ttsEngine;
  }
  const carried = qwenVoiceName(rep);
  if (!carried) return;
  if (noneHere && offerable.length === 0) {
    if (nodes.some((n) => hasClone(n.c))) rep.clonedNoneHere = true;
    else linkOnly();
    return;
  }
  if (!hasSlot(first.row) && !offerable.some((n) => qwenVoiceName(n.row) === carried)) {
    if (rep.ttsEngine !== 'qwen') linkOnly();
    return;
  }
  /* #7053 - the save of a design writes no book of another language: that of the row it takes the
     design from, which for a book with none is told by the others, last by the opened row. */
  if (isDesigned(rep)) {
    const holds = (n: Node) => qwenVoiceName(n.row) === carried;
    const writer = hasSlot(first.row)
      ? first
      : (offerable.find((n) => holds(n) && sameLanguage(n.language, first.language)) ?? first);
    const told = languagesOf(writer, all);
    rep.designLanguages = told.length ? told : [primaryLanguage(first.language) ?? []].flat();
  }
  const written = nodes.filter((n) => inLanguages(n.language, rep.designLanguages));
  const names = new Set(written.map((n) => qwenVoiceName(n.c)).filter(Boolean));
  if (names.size > 1 || written.some((n) => cloned.has(qwenVoiceName(n.c)))) {
    if (noneHere) rep.voicesDifferNoneHere = true;
  } else if (!written.every(speaks)) rep.someWithoutVoice = true;
}

/**
 * @param anchor        the modal's target book cast (open book = redux, else fetched)
 * @param siblings      every OTHER confirmed series-mate's cast (carries sourceBookId)
 * @param anchorBookId  the anchor's bookId, so the notLinkedTo guard works across the seam
 * @param anchorLanguage  the anchor book's language, when it sets one
 */
export function mergeSeriesCast(
  anchor: Character[],
  siblings: Character[],
  anchorBookId = '',
  anchorLanguage?: string,
): Character[] {
  /* Anchors first, so a row's first node is an anchor whenever it has one. */
  const own = anchor.map(withoutBorrowedVoice);
  const siblingRows = new Map<string, Character[]>();
  for (const c of siblings) {
    const id = c.sourceBookId ?? '';
    siblingRows.set(id, [...(siblingRows.get(id) ?? []), withoutBorrowedVoice(c)]);
  }
  const nodeOf = (
    c: Character,
    bookId: string,
    bookCast: Character[],
    language: string | undefined,
  ): Node => {
    const row = withoutBorrowedVoice(c);
    return {
      c,
      row,
      bookId,
      language,
      linkId: writeKey(row, bookCast),
      nameKeys: nameKeysOf(row),
      borrows: borrowsVoiceLink(row, bookCast),
    };
  };
  const nodes: Node[] = [
    ...anchor.map((c) => nodeOf(c, anchorBookId, own, anchorLanguage)),
    ...siblings.map((c) =>
      nodeOf(
        c,
        c.sourceBookId ?? '',
        siblingRows.get(c.sourceBookId ?? '')!,
        c.sourceBookLanguage,
      ),
    ),
  ];

  /* PR #4109 review pass 3 -- two rows the server's group (voice-override-linked `inGroup`)
     keeps apart never share a row here, or the row would carry the decliner's voice onto the
     declined book (marked "unchanged", or a refused Approve). A "Don't reuse" pair, in either
     direction; and rows on different uuids when either uuid is held by a decline-marked row,
     since only the decliner carries the marker and its followers sit on its uuid. The server
     also reads a separation record the client cannot see, so a "Don't reuse" voice whose
     decliner is not in this series cast (an unconfirmed book) still collapses here. */
  /* `as`: the rows as shown, or as the server reads them. */
  const declinerUuidsOf = (as: 'c' | 'row') =>
    new Set(
      nodes
        .filter((x) => !!x[as].voiceUuid && (x[as].declinedVoiceFrom ?? []).length > 0)
        .map((x) => x[as].voiceUuid as string),
    );
  const declinerUuids = { c: declinerUuidsOf('c'), row: declinerUuidsOf('row') };
  const declineApart = (a: Node, b: Node, as: 'c' | 'row') =>
    declines(a[as], b[as], b.bookId) ||
    declines(b[as], a[as], a.bookId) ||
    (a[as].voiceUuid !== b[as].voiceUuid &&
      [a[as].voiceUuid, b[as].voiceUuid].some((u) => !!u && declinerUuids[as].has(u)));
  const keptApart = (a: Node, b: Node) =>
    markedDifferent(a, b) || declineApart(a, b, 'c') || declineApart(a, b, 'row');

  /* The rows up a character's link chain that are here, nearest first. A loop ends it. */
  const chainUp = (from: Node): Node[] => {
    const out: Node[] = [];
    for (let at: Node | undefined = from; at; ) {
      const link: Character['matchedFrom'] = at.row.matchedFrom;
      const id: string = link?.characterId ?? at.row.id;
      at = link?.bookId
        ? nodes.find((n) => n.bookId === link.bookId && n.row.id === id)
        : undefined;
      if (!at || at === from || out.includes(at)) break;
      out.push(at);
    }
    return out;
  };
  /* By character, so that `asDesigned` finds the chain of the row it was made from. */
  const chains = new Map(nodes.map((n) => [n.c, chainUp(n)]));
  const chainOf = (n: Node) => chains.get(n.c)!;
  const same = (a: Node, b: Node) => samePerson(a, b, chainOf);
  /* A row speaks through a voice of its own, or through a link that leads to one. */
  const hasVoice = (n: Node) => hasSlot(n.c) || chainOf(n).some((x) => hasSlot(x.c));

  /* Quadratic, but the nodes are one series' cast rendered on modal open, not a hot loop. */
  const rows: Node[][] = [];
  for (const node of nodes) {
    const row = rows.find((r) => same(r[0], node) && !r.some((m) => keptApart(m, node)));
    if (row) row.push(node);
    else rows.push([node]);
  }

  /* A row that only borrows its link leaves it, and the voice it had there, when it is designed. */
  const asDesigned = (n: Node): Node =>
    n.borrows ? { ...n, linkId: n.row.id, row: { ...n.row, voiceUuid: undefined } } : n;
  const apart = (from: Node, to: Node) => markedDifferent(from, to) || declineApart(from, to, 'row');

  /* Would an approve that starts at `from`, with a new design or without, write `to`? */
  const reaches = (from: Node, to: Node) => {
    /* The design of `from` moves such a row off their one voice, and off its link too. */
    const moved = !!to.row.voiceUuid && to.row.voiceUuid === from.row.voiceUuid;
    return [from, asDesigned(from)].some(
      (f) => !apart(f, to) && (same(f, to) || (moved && same(f, asDesigned(to)))),
    );
  };

  /* The first design of a row with an old "Don't reuse" mark separates it, and takes along the rows
     on its link id (its own id, when it only borrowed one): in its own book, and in a book where one
     of them is linked to it. */
  const rawLinkId = ({ row }: Node) => row.voiceId ?? row.id;
  const goesAlong = (n: Node, to: Node): boolean => {
    const from = asDesigned(n);
    if (!n.row.declinedVoiceFrom?.length || rawLinkId(to) !== from.linkId) return false;
    if (to.bookId === n.bookId) return !apart(from, to);
    return nodes.some(
      (x) => x.bookId === to.bookId && rawLinkId(x) === from.linkId && chainOf(x).includes(n),
    );
  };

  /* #6597 -- the row that left `n` behind on the file of `uuid`: up her link chain, or that of the
     character she shares with on purpose, one who has a voice on another file. Nobody left a row
     that has no slot on the file: one with no slot, or on a My voice. A row with a voice of
     her own ends the walk, and a book that is not here tells nothing. The window's design of a row
     on a My voice is not leaving (`designUuid`, which the types do not list). */
  const leftBy = (n: Node, uuid: string): Node | undefined => {
    if (!hasSlot(n.row) || n.row.overrideTtsVoices?.qwen?.libraryUuid) return undefined;
    const { sharedVoiceId, voiceId, id } = n.row;
    const shares = !!sharedVoiceId && sharedVoiceId === voiceId && sharedVoiceId !== id;
    const host = shares
      ? nodes.find((x) => x.row.id === sharedVoiceId && hasSlot(x.row) && x.row.voiceUuid === uuid)
      : undefined;
    for (const x of chainOf(host ?? n)) {
      const slot = x.row.overrideTtsVoices?.qwen as { libraryUuid?: string; designUuid?: string } | undefined;
      if (!hasSlot(x.row)) continue;
      if (slot?.designUuid === uuid) return undefined;
      if (x.row.voiceUuid !== uuid || slot?.libraryUuid) return x;
      if (x.row.ownVoiceId && x.row.ownVoiceId === x.row.voiceId) return undefined;
    }
    return undefined;
  };

  /* Would a new design for `n` change what `to` plays? With a uuid it writes that uuid's file,
     for everybody on it: no mark counts there, but a row that left the share is moved off first, and
     so is one who was left behind, unless `n` was left by the same character or is the same person.
     Without one the row gets a uuid together with the same person's rows on its link id. A row that left the
     share and that `n` follows is one group with it, and gets the new voice too. When `n` itself
     left the share, it keeps the uuid of its own voice, for the rows linked to it. */
  const designChanges = (n: Node, to: Node): boolean => {
    if (!playsDesign(to)) return false;
    const from = asDesigned(n);
    const { voiceUuid, voiceId, ownVoiceId } = to.row;
    const left = !!ownVoiceId && ownVoiceId === voiceId;
    const oneGroup = left && chainOf(n).includes(to);
    const kept = n.borrows && hasSlot(n.row) ? n.row.voiceUuid : undefined;
    if (kept && to.c.voiceUuid === kept && chainOf(to).includes(n)) return true;
    const onUuid = from.row.voiceUuid;
    if (onUuid) {
      if (to.c.voiceUuid !== onUuid) return false;
      if (oneGroup || !hasSlot(to.row)) return true;
      return !left && (leftBy(n, onUuid) === leftBy(to, onUuid) || same(from, to));
    }
    if (voiceUuid) return false;
    if (goesAlong(n, to)) return true;
    if (to.linkId !== from.linkId) return false;
    return oneGroup || (!to.borrows && !apart(from, to) && same(from, to));
  };
  /* `changed`, with the rows that have no voice of their own and speak through a changed one. */
  const withFollowers = (changed: Set<Node>): Set<Node> => {
    const follows = (n: Node) => {
      if (changed.has(n) || hasSlot(n.row) || hasClone(n.c)) return false;
      const at = chainOf(n).find((x) => changed.has(x) || hasSlot(x.row));
      return !!at && changed.has(at);
    };
    return new Set([...changed, ...nodes.filter(follows)]);
  };

  const idCount = new Map<string, number>();
  for (const [{ c }] of rows) idCount.set(c.id, (idCount.get(c.id) ?? 0) + 1);

  /* Build one row per person. The first node's identity wins; every other member folds its
     line count + (if the rep lacks one) its persona in. Fresh copies — never mutate the
     source objects. */
  return rows.map((row) => {
    const [first] = row;
    const rep: Character = { ...first.c, lines: 0, members: row.map((n) => n.c) };
    for (const { c } of row) {
      rep.lines = (rep.lines ?? 0) + (c.lines ?? 0);
      if (!rep.voiceStyle && c.voiceStyle) rep.voiceStyle = c.voiceStyle;
    }
    carryVoice(rep, row, hasVoice, anchorBookId, nodes);
    /* #7100 - before a new design lands, the server gives a linked character of another language the
       voice she speaks with as her own (`keepLinkedVoices`), so she keeps it: everybody who speaks
       the first one's voice, when that one holds it, else those whose link leads through her. */
    const keepsOld = (n: Node): boolean => {
      const spoken = qwenVoiceName(first.c);
      if (!spoken || hasSlot(n.row) || !isDesigned(n.c) || qwenVoiceName(n.c) !== spoken) return false;
      if (hasSlot(first.row)) return true;
      const up = chainOf(n);
      const end = up.findIndex((x) => hasSlot(x.row));
      return up.slice(0, end < 0 ? up.length : end + 1).includes(first);
    };
    /* #7100 - who is not written for `languages`, but follows a character who is, and so plays another
       voice than before: on any row, as a link crosses them. Without `voice`, it is a new design. */
    const followers = (languages: string[] | undefined, voice?: string): Character[] | undefined => {
      const written = nodes.filter(
        (n) =>
          !hasClone(n.c) &&
          (n === first || reaches(first, n)) &&
          inLanguages(n.language, languages),
      );
      const changed = withFollowers(new Set(written));
      const out = nodes.filter(
        (n) =>
          changed.has(n) &&
          !inLanguages(n.language, languages) &&
          /* An engine of her own stays hers; the link lends only what she lacks. */
          (n.row.ttsEngine ?? 'qwen') === 'qwen' &&
          (voice ? n.c.ttsEngine !== 'qwen' || qwenVoiceName(n.c) !== voice : !keepsOld(n)),
      );
      return out.length > 0 ? out.map((n) => n.c) : undefined;
    };
    const carried = qwenVoiceName(rep);
    if (carried) rep.linkedFollow = followers(rep.designLanguages, carried);
    rep.linkedFollowNewDesign = followers([primaryLanguage(first.language) ?? []].flat());
    const others = (
      changed: (n: Node) => boolean,
      design: boolean,
      languages = [primaryLanguage(first.language) ?? []].flat(),
    ): Character[] | undefined => {
      const all = withFollowers(new Set(nodes.filter(changed)));
      /* #7053 - a design reaches no book of another language. */
      const out = nodes.filter(
        (n) =>
          all.has(n) &&
          !row.includes(n) &&
          (!design || inLanguages(n.language, languages)),
      );
      return out.length > 0 ? out.map((n) => n.c) : undefined;
    };
    /* A row with no voice is approved with a new design. */
    rep.alsoReaches = others(
      (n) => !hasClone(n.c) && (n === first || reaches(first, n)),
      !qwenVoiceName(rep) || isDesigned(rep),
      rep.designLanguages,
    );
    rep.designReaches = others(
      (n) => (n === first ? playsDesign(n) : designChanges(first, n)),
      true,
    );
    /* An anchor row keeps the plain id. */
    rep.rowKey =
      nodes.indexOf(first) >= anchor.length && idCount.get(rep.id)! > 1
        ? `${rep.sourceBookId}::${rep.id}`
        : rep.id;
    return rep;
  });
}
