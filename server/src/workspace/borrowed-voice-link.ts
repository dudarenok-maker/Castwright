/* #6243: a voice link that an old "Assign" left on a row. It names another character's voice but
   holds no voice, and a design of the row would write to that character's voice through it. */
import { withCastLock } from './cast-lock.js';
import { castJsonPath } from './paths.js';
import { readJson, writeJsonAtomic } from './state-io.js';

export interface BorrowableRow {
  id: string;
  voiceId?: string;
  voiceUuid?: string;
  voiceState?: string;
  matchedFrom?: { bookId?: string } | null;
  matchFactors?: unknown;
  overrideTtsVoices?: { qwen?: { name?: string; libraryUuid?: string } } | null;
  overrideTtsVoice?: { engine: string; name?: string } | null;
}

/* The singular overrideTtsVoice is the old format; the render still counts it (voice-mapping.ts). */
const hasSlot = (r: BorrowableRow): boolean =>
  !!(
    r.overrideTtsVoices?.qwen?.name ||
    r.overrideTtsVoices?.qwen?.libraryUuid ||
    (r.overrideTtsVoice?.engine === 'qwen' && r.overrideTtsVoice.name)
  );

/** Does this row carry a link it only borrowed? Never true for a link that names a book. */
export function borrowsVoiceLink(row: BorrowableRow, rows: BorrowableRow[]): boolean {
  if (row.matchedFrom?.bookId) return false;
  if (row.matchedFrom) return true;
  if (!row.voiceId || row.voiceId === row.id) return false;
  return rows.some(
    (o) =>
      o.id !== row.id &&
      (o.id === row.voiceId ||
        (o.voiceId === row.voiceId && (!!o.matchedFrom?.bookId || (hasSlot(o) && !hasSlot(row))))),
  );
}

/** The row without its link. The caller has checked `borrowsVoiceLink`. */
export function withoutVoiceLink<T extends BorrowableRow>(row: T): T {
  const next = { ...row };
  delete next.voiceId;
  delete next.matchedFrom;
  delete next.matchFactors;
  if (next.voiceState === 'reused') next.voiceState = 'generated';
  return next;
}

/** Read the row a design is about to start from, dropping a borrowed link from cast.json first.
    A row with no Qwen slot loses its `voiceUuid` too: an older design can have stamped the
    source's uuid on it. A slot without a uuid renders from the file under `voiceId`, so that
    row is left as it is. */
export async function readRowForDesign<T extends BorrowableRow>(
  bookDir: string,
  characterId: string,
): Promise<T | undefined> {
  const read = async () => {
    const cast = await readJson<{ characters?: T[] }>(castJsonPath(bookDir));
    const row = cast?.characters?.find((c) => c.id === characterId);
    const repair = !!row && borrowsVoiceLink(row, cast!.characters!) && (!hasSlot(row) || !!row.voiceUuid);
    return { cast, row, repair };
  };
  const peek = await read();
  if (!peek.repair) return peek.row;
  return withCastLock(bookDir, async () => {
    const { cast, row, repair } = await read();
    if (!cast?.characters || !row || !repair) return row;
    const next = withoutVoiceLink(row);
    if (!hasSlot(row)) delete next.voiceUuid;
    cast.characters[cast.characters.indexOf(row)] = next;
    await writeJsonAtomic(castJsonPath(bookDir), cast);
    return next;
  });
}
