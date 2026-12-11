import { describe, expect, it } from 'vitest';
import { parseInWorker } from './parse-in-worker.js';

const STACK = 'WorkerStack: boom\n    at parser (worker)';

/* A stand-in worker that posts the rejection parse-worker.ts would serialise.
   The error name travels in `fileName`, so one entry serves every case. */
const rejectingWorker = new URL(
  `data:text/javascript,${encodeURIComponent(`
    import { parentPort, workerData } from 'node:worker_threads';
    parentPort.postMessage({
      ok: false,
      error: {
        kind: 'Error',
        name: workerData.fileName,
        message: 'boom',
        stack: ${JSON.stringify(STACK)},
        code: 'EFAKE',
      },
    });
  `)}`,
);

const rejectionNamed = (name: string): Promise<Error & { code?: string }> =>
  parseInWorker(
    { format: 'epub', buffer: Buffer.alloc(0), fileName: name, extractorVersion: 1 },
    { workerUrl: rejectingWorker },
  ).then(
    () => {
      throw new Error('expected a rejection');
    },
    (e) => e,
  );

describe('parseInWorker rebuilds built-in error classes by name', () => {
  it.each([TypeError, RangeError, SyntaxError, ReferenceError, EvalError, URIError])(
    'rebuilds %o',
    async (ctor) => {
      const err = await rejectionNamed(ctor.name);
      expect(err).toBeInstanceOf(ctor);
      expect(err.name).toBe(ctor.name);
      expect(err.message).toBe('boom');
      expect(err.stack).toBe(STACK);
      expect(err.code).toBe('EFAKE');
    },
    30_000,
  );

  /* `constructor` and `AggregateError` guard the closed map: an inherited
     object key or a global outside the list must not pick the class. */
  it.each(['FooError', 'constructor', 'AggregateError'])(
    'keeps %s as a plain Error with that name',
    async (name) => {
      const err = await rejectionNamed(name);
      expect(Object.getPrototypeOf(err)).toBe(Error.prototype);
      expect(err.name).toBe(name);
      expect(err.message).toBe('boom');
      expect(err.stack).toBe(STACK);
      expect(err.code).toBe('EFAKE');
    },
    30_000,
  );
});
