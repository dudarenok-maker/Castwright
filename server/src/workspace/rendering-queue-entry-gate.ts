/* Stateless leaf gate for "is a render running for this queue entry" (#6598).

   Imports nothing. `routes/generation.ts` owns the job registry and registers its accessor here;
   `routes/queue.ts` reads it without loading that heavy route module. Unregistered answers false:
   without the generation route no render can be running. */

let reader: ((entryId: string) => boolean) | null = null;

export function setQueueEntryRenderingReader(fn: (entryId: string) => boolean): void {
  reader = fn;
}

export function isQueueEntryRendering(entryId: string): boolean {
  return reader?.(entryId) ?? false;
}
