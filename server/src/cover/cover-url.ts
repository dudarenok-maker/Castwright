/* The single place a cover URL is minted (plan 302, #4013). The bytes live at
   one path per book, so the URL carries a numeric version: every cover change
   is a new URL to the browser and the companion. A leaf: no imports. */

/** Where a book's current cover came from. Wider than the provider set
    `CoverSource` in `sources/types.ts`, which stays as it is. */
export type CoverImageSource = 'openlibrary' | 'apple' | 'google' | 'local' | 'epub' | 'designed';

interface VersionedCover {
  version?: number;
  fetchedAt?: string;
  uploadedAt?: string;
}

/** `version`, else the legacy write timestamp in epoch ms, else 0. */
export function coverVersion(coverImage: VersionedCover | undefined): number {
  if (typeof coverImage?.version === 'number') return coverImage.version;
  const at = Date.parse(coverImage?.fetchedAt ?? coverImage?.uploadedAt ?? '');
  return Number.isFinite(at) ? at : 0;
}

export function coverImageUrlFor(bookId: string, coverImage: VersionedCover | undefined): string {
  return `/api/books/${encodeURIComponent(bookId)}/cover?v=${coverVersion(coverImage)}`;
}
