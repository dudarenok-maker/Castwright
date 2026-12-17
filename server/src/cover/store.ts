/* Cover byte download + state.json provenance patching. Source-agnostic:
   fetchCoverJpeg fetches any candidate URL (always re-derived server-side
   via findCandidateById — never a client-supplied URL, preserving the
   no-SSRF property), checks it against the size caps, and re-encodes it to a
   clean sharp-written JPEG (so every provider body — GIF, WebP, PNG, JPEG
   with trailing junk — lands as a decodable cover.jpg). It writes nothing:
   callers pass the bytes to writeCoverFile (atomic tmp + rename) from inside
   patchStateCover's state-json lock (#3700). backgroundFetchCover is the
   fire-and-forget import hook. */

import { BOOK_GONE, withBookOp } from '../workspace/book-op-lock.js';
import { updateStateAtDir } from '../workspace/book-state-update.js';
import { coverImagePath } from '../workspace/paths.js';
import type { BookStateJson } from '../workspace/scan.js';
import type { CoverCandidate } from './sources/types.js';
import { MAX_COVER_BYTES } from './limits.js';
import { firstAvailableCover } from './search.js';
import { reencodeToJpeg } from './reencode.js';
import { writeDesignedCover } from './designed-write.js';
import { writeCoverFile } from './write-file.js';

export { writeCoverFile };

const DOWNLOAD_TIMEOUT_MS = 10_000;

export type CoverDownloadErrorKind = 'timeout' | 'http' | 'invalid' | 'too_large';

export class CoverDownloadError extends Error {
  constructor(
    public kind: CoverDownloadErrorKind,
    message: string,
  ) {
    super(message);
    this.name = 'CoverDownloadError';
  }
}

/** Fetch a candidate URL and return it as a clean JPEG - NO disk write, so a
    caller can defer the write until it has confirmed (under the state-json
    lock) that the book still exists. */
export async function fetchCoverJpeg(url: string): Promise<Buffer> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), DOWNLOAD_TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetch(url, {
      signal: ctrl.signal,
      headers: {
        'User-Agent': 'castwright/1.0 (https://github.com/dudarenok-maker/Castwright)',
      },
    });
  } catch (e) {
    if ((e as Error).name === 'AbortError') {
      throw new CoverDownloadError('timeout', 'Cover download timed out.');
    }
    throw new CoverDownloadError('http', `Cover download failed: ${(e as Error).message}`);
  } finally {
    clearTimeout(timer);
  }

  if (!res.ok) {
    throw new CoverDownloadError('http', `Cover download returned HTTP ${res.status}.`);
  }
  const ctype = res.headers.get('content-type') ?? '';
  if (!ctype.toLowerCase().startsWith('image/')) {
    throw new CoverDownloadError('invalid', `Response is not an image (content-type: ${ctype || 'unknown'}).`);
  }
  const buffer = Buffer.from(await res.arrayBuffer());
  if (buffer.length === 0) throw new CoverDownloadError('invalid', 'Cover body is empty.');
  if (buffer.length > MAX_COVER_BYTES) {
    throw new CoverDownloadError('too_large', `Cover exceeds ${MAX_COVER_BYTES} bytes (got ${buffer.length}).`);
  }

  /* #3535 (operator decision, option a): normalise every provider body to a
     clean sharp-written JPEG before it lands as cover.jpg — a GIF/WebP stored
     verbatim fails the m4b export's content probing, and a JPEG with trailing
     bytes defeats it the same way. Tolerant: a provider JPEG that is merely
     damaged (e.g. missing its EOI) still decodes, so it is kept; a body
     sharp cannot decode at all is an invalid cover. */
  let reencoded: Buffer;
  try {
    reencoded = await reencodeToJpeg(buffer, { tolerant: true });
  } catch (e) {
    throw new CoverDownloadError('invalid', `Cover is not a decodable image: ${(e as Error).message}`);
  }

  return reencoded;
}

/** Record provenance of the just-downloaded cover onto state.json so a
    library scan surfaces `coverImageUrl`. Locked read-modify-write (#3400): a
    chapter restructure holds the same book lock. */
export async function patchStateCover(
  bookDir: string,
  candidate: Pick<CoverCandidate, 'id' | 'source' | 'coverUrl'>,
  /** Runs inside the lock once state.json is confirmed present - the cover
      file write, so nothing lands in a book folder that moved or was deleted. */
  beforeWrite?: () => Promise<void>,
): Promise<number | false> {
  const version = Date.now();
  /* #3400 + #3700 -- read-modify-write under the per-book lock and the
     state-json leaf lock (`updateStateAtDir`). `false` = state.json absent
     (deleted/moved while queued): nothing was written. Otherwise the written
     cover's `version`. */
  const wrote = await updateStateAtDir(
    bookDir,
    (state) => {
      state.coverImage = {
        version,
        source: candidate.source,
        candidateId: candidate.id,
        originalUrl: candidate.coverUrl,
        fetchedAt: new Date().toISOString(),
      };
      state.updatedAt = new Date().toISOString();
      return state;
    },
    { beforeWrite },
  );
  return wrote && version;
}

/** `patchStateCover`, but writes nothing (the file included) unless `when`
    accepts the cover the book has now, read inside the state lock. */
export async function patchStateCoverIf(
  bookDir: string,
  candidate: Pick<CoverCandidate, 'id' | 'source' | 'coverUrl'>,
  when: (current: BookStateJson['coverImage']) => boolean,
  beforeWrite?: () => Promise<void>,
): Promise<number | false> {
  const version = Date.now();
  const wrote = await updateStateAtDir(
    bookDir,
    (state) => {
      if (!when(state.coverImage)) return null;
      state.coverImage = {
        version,
        source: candidate.source,
        candidateId: candidate.id,
        originalUrl: candidate.coverUrl,
        fetchedAt: new Date().toISOString(),
      };
      state.updatedAt = new Date().toISOString();
      return state;
    },
    { beforeWrite },
  );
  return wrote && version;
}

/** Inverse of patchStateCover -- DELETE reverts to the procedural gradient.
    `beforeWrite` (the cover-file removal) runs inside the lock once state.json
    is confirmed present; `false` = absent, nothing was removed or written. */
export async function clearStateCover(
  bookDir: string,
  beforeWrite?: () => Promise<void>,
): Promise<boolean> {
  return updateStateAtDir(
    bookDir,
    (state) => {
      delete state.coverImage;
      state.updatedAt = new Date().toISOString();
      return state;
    },
    { beforeWrite },
  );
}

/** Books whose `backgroundFetchCover` is still running. */
export const coverSearchesInFlight = new Set<string>();

/** Fire-and-forget import hook. Priority-order first hit across all sources;
    downloads it and patches state.json, never over a cover the book already has.
    No match or a failed download ends in the designed cover. Swallows every
    error — a cover-source outage must never fail an import. */
export async function backgroundFetchCover(
  bookDir: string,
  title: string,
  author: string,
  bookId: string,
): Promise<void> {
  coverSearchesInFlight.add(bookId);
  try {
    let found: { top: CoverCandidate; jpeg: Buffer } | null = null;
    try {
      const top = await firstAvailableCover(title, author);
      if (top) found = { top, jpeg: await fetchCoverJpeg(top.coverUrl) };
      else console.log(`[cover] no match for "${title}" by "${author}" (${bookId})`);
    } catch (e) {
      console.warn(`[cover] background fetch failed for ${bookId}: ${(e as Error).message}`);
    }
    if (!found) {
      await writeDesignedCover(bookId, bookDir);
      return;
    }
    const { top, jpeg } = found;
    /* #3711 — the fetch above ran outside any lock (it can be slow); the WRITE runs
       under book-op, on the folder the book lives in NOW, so a rename that landed
       while the fetch was in flight gets the cover in the new folder rather than a
       recreated old one. `bookDir` is only the resolve hint. */
    const written = await withBookOp(
      bookId,
      ({ bookDir: current }) =>
        patchStateCoverIf(
          current,
          top,
          (cover) => cover === undefined,
          () => writeCoverFile(coverImagePath(current), jpeg),
        ),
      { hintDir: bookDir },
    );
    if (written === BOOK_GONE || !written) return;
    console.log(`[cover] fetched ${top.id} (${top.source}) for ${bookId}`);
  } catch (e) {
    console.warn(`[cover] background fetch failed for ${bookId}: ${(e as Error).message}`);
  } finally {
    coverSearchesInFlight.delete(bookId);
  }
}
