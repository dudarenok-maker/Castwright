/* #6919 -- a state.json another program holds. A test file wires it in with
   `vi.mock('../workspace/state-migrate.js', ...)` around `heldRead`. */

export const held = {
  /** Paths whose every read throws EBUSY. */
  always: new Set<string>(),
  /** Paths whose next read only throws EBUSY. */
  once: new Set<string>(),
  /** Every state.json read, in order. */
  reads: [] as string[],
  clear(): void {
    this.always.clear();
    this.once.clear();
    this.reads.length = 0;
  },
};

export function heldRead<T>(real: (path: string) => Promise<T>) {
  return async (path: string): Promise<T> => {
    held.reads.push(path);
    if (held.once.delete(path) || held.always.has(path)) {
      throw Object.assign(new Error(`EBUSY: resource busy or locked, open '${path}'`), { code: 'EBUSY' });
    }
    return real(path);
  };
}
