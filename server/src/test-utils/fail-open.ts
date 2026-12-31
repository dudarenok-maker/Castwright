import fs from 'node:fs';
import { resolve } from 'node:path';
import { Readable } from 'node:stream';
import { vi } from 'vitest';

/** Make `res.sendFile` fail to open `file` with EBUSY, as when another program
    holds it (#6918). `send` opens it through `fs.createReadStream`, after it has
    set the file's headers. Undone by `vi.restoreAllMocks()`. */
export function failOpen(file: string): void {
  const real = fs.createReadStream;
  vi.spyOn(fs, 'createReadStream').mockImplementation(((path: string, options?: object) => {
    if (resolve(path) !== resolve(file)) return real(path, options);
    return new Readable({
      read() {
        this.destroy(
          Object.assign(new Error(`EBUSY: resource busy or locked, open '${path}'`), {
            code: 'EBUSY',
            syscall: 'open',
            path,
          }),
        );
      },
    });
  }) as never);
}
