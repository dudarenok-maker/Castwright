import { parseBulletText, type BulletPart } from '../lib/release-notes';

function renderParts(parts: BulletPart[]) {
  return parts.map((p, i) =>
    p.href ? (
      <a key={i} href={p.href} target="_blank" rel="noreferrer" className="text-magenta underline">
        {p.text}
      </a>
    ) : (
      p.text
    ),
  );
}

/** Release note text with its **bold** runs and [words](address) links rendered,
 *  without pulling in a markdown dependency. */
export function ReleaseNoteText({ text }: { text: string }) {
  return parseBulletText(text).map((run, i) =>
    run.bold ? (
      <strong key={i} className="text-ink font-semibold">
        {renderParts(run.parts)}
      </strong>
    ) : (
      <span key={i}>{renderParts(run.parts)}</span>
    ),
  );
}
