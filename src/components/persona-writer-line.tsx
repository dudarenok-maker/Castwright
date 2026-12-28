/* #6222 — who writes the voice descriptions, shown where a design starts: people who already use
   Castwright never see setup again, so this line is what tells them. The writer is the one the
   server reports; until it answers there is nothing to show. */

import type { UserSettings } from '../lib/types';

export function PersonaWriterLine({
  writer,
  className = '',
}: {
  writer: UserSettings['personaWriter'];
  className?: string;
}) {
  if (!writer) return null;
  return (
    <p
      data-testid="persona-writer-line"
      className={`text-xs text-ink/60 wrap-break-word ${className}`}
    >
      {writer.problem ?? `Voice descriptions: ${writer.label}`}
    </p>
  );
}
