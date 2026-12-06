/* The "emptied by the user" mark in `manuscript-edits.json` (`emptiedChapterIds`)
 * — #5319. Owner decision (2026-12-06): a chapter the user emptied stays empty on
 * every non-fresh path, and the mark lives next to the edit itself. Leaf module
 * with no imports so it cannot close an import cycle. */

/* The file's mark; absent is undefined, a malformed field throws before anything is written. */
export function emptiedChapterIds(
  onDisk: { emptiedChapterIds?: unknown } | null | undefined,
): number[] | undefined {
  const ids = onDisk?.emptiedChapterIds;
  if (ids !== undefined && !(Array.isArray(ids) && ids.every((id) => Number.isInteger(id)))) {
    throw new Error('manuscript-edits.json has a malformed emptiedChapterIds');
  }
  return ids as number[] | undefined;
}

/* The mark to write next to `written`: ids are re-keyed through `remap` when
 * given (an id with no entry is dropped), then every chapter that has a sentence
 * in `written` loses its mark. Undefined when empty, so callers spread it only
 * when present. */
export function carryEmptiedChapterIds(
  ids: Iterable<number> | undefined,
  written: readonly { chapterId: number }[],
  remap?: Readonly<Record<number, number>>,
): number[] | undefined {
  const present = new Set(written.map((s) => s.chapterId));
  const out = new Set<number>();
  for (const id of ids ?? []) {
    const mapped = remap ? remap[id] : id;
    if (mapped !== undefined && !present.has(mapped)) out.add(mapped);
  }
  return out.size ? [...out].sort((a, b) => a - b) : undefined;
}
