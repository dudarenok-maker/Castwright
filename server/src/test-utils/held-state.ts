/* #6919 -- a state.json another program holds. A test file wires it in with
   `vi.mock('../workspace/state-migrate.js', ...)` around `heldRead`. */

export const held = {
  /** Paths whose every read throws EBUSY. */
  always: new Set<string>(),
  /** Paths whose next read only throws EBUSY. */
  once: new Set<string>(),
  /** Paths that are held once they have been read this many times. */
  from: new Map<string, number>(),
  /** Every state.json read, in order. */
  reads: [] as string[],
  clear(): void {
    this.always.clear();
    this.once.clear();
    this.from.clear();
    this.reads.length = 0;
  },
};

export function heldRead<T>(real: (path: string) => Promise<T>) {
  return async (path: string): Promise<T> => {
    held.reads.push(path);
    const after = held.from.get(path);
    const late = after !== undefined && held.reads.filter((p) => p === path).length > after;
    if (held.once.delete(path) || held.always.has(path) || late) {
      throw Object.assign(new Error(`EBUSY: resource busy or locked, open '${path}'`), { code: 'EBUSY' });
    }
    return real(path);
  };
}
