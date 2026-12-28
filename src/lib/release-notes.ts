/* Parse the bundled RELEASE_NOTES.md (served verbatim via GET /api/info as
   `releaseNotes`) into per-version sections. fe-37 made the notes a multi-version,
   newest-first brand-voice history; the #/release-notes view renders the whole
   history, while the What's-new banner renders only the latest section.

   Format (one section per release, newest first):

     # Castwright 1.7.0
     - **Headline.** Body sentence.
     - ...

     # Castwright 1.6.0
     - ... */

export interface ReleaseNote {
  /** The heading text, e.g. "Castwright 1.7.0" or "Castwright 1.5.0 — the first full Castwright". */
  heading: string;
  /** The semver pulled from the heading (e.g. "1.7.0"), or null if none. */
  version: string | null;
  /** Bullet lines, leading "- " stripped; **bold** markers preserved. */
  bullets: string[];
}

const VERSION_RE = /(\d+\.\d+\.\d+)/;

/** First semver found in heading/text, or null — the single version-extraction
 *  rule shared by this parser and the mock's release-notes trimmer (api.ts
 *  trimUnreleasedReleaseNotes), so the two can't drift. */
export function firstVersionIn(text: string): string | null {
  return VERSION_RE.exec(text)?.[1] ?? null;
}

export function parseReleaseNotes(md: string): ReleaseNote[] {
  const notes: ReleaseNote[] = [];
  let current: ReleaseNote | null = null;
  for (const raw of (md ?? '').split(/\r?\n/)) {
    const line = raw.trim();
    const heading = /^#{1,2}\s+(.*)$/.exec(line);
    if (heading) {
      const text = heading[1].trim();
      current = { heading: text, version: firstVersionIn(text), bullets: [] };
      notes.push(current);
      continue;
    }
    const bullet = /^[-*]\s+(.*)$/.exec(line);
    if (bullet && current) current.bullets.push(bullet[1].trim());
  }
  return notes;
}

/** A stretch of bullet text; `href` is set when it is a link's words. */
export interface BulletPart {
  text: string;
  href?: string;
}

export interface BulletRun {
  bold: boolean;
  parts: BulletPart[];
}

/* [words](http(s) address), allowing one level of parentheses in the address. */
const LINK_RE = /\[([^[\]]+)\]\((https?:\/\/[^\s()]*(?:\([^\s()]*\)[^\s()]*)*)\)/gi;

/** Split a bullet into bold / plain runs (odd `**` segments are bold) and, within
 *  each, into text and links. Anything but a well-formed http(s) link stays text. */
export function parseBulletText(text: string): BulletRun[] {
  return text
    .split('**')
    .map((segment, i) => {
      const parts: BulletPart[] = [];
      let end = 0;
      for (const match of segment.matchAll(LINK_RE)) {
        parts.push({ text: segment.slice(end, match.index) });
        parts.push({ text: match[1], href: match[2] });
        end = match.index + match[0].length;
      }
      parts.push({ text: segment.slice(end) });
      return { bold: i % 2 === 1, parts: parts.filter((p) => p.text !== '') };
    })
    .filter((run) => run.parts.length > 0);
}

/** The newest section (first in the file), or null if the notes are empty. */
export function latestReleaseNote(md: string): ReleaseNote | null {
  return parseReleaseNotes(md)[0] ?? null;
}
