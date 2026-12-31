import fs from 'node:fs';
import { resolve } from 'node:path';
import { Readable } from 'node:stream';
import { vi } from 'vitest';

/* `send` (behind `res.sendFile` and `express.static`) opens a file through
   `fs.createReadStream`, after it has set the file's headers. These swap that
   stream for a failing one (#6918). Undone by `vi.restoreAllMocks()`. */
function replaceStream(file: string, make: (path: string) => Readable): void {
  const real = fs.createReadStream;
  vi.spyOn(fs, 'createReadStream').mockImplementation(((path: string, options?: object) =>
    resolve(path) === resolve(file) ? make(path) : real(path, options)) as never);
}

function fsError(code: string, syscall: string, path: string): Error {
  return Object.assign(new Error(`${code}: ${syscall} '${path}'`), { code, syscall, path });
}

/** `file` cannot be opened: EBUSY as when another program holds it, or ENOENT
    as when it was deleted just before the send. */
export function failOpen(file: string, code = 'EBUSY'): void {
  replaceStream(
    file,
    (path) =>
      new Readable({
        read() {
          this.destroy(fsError(code, 'open', path));
        },
      }),
  );
}

/** The read of `file` fails after `sent` bytes went out. */
export function failRead(file: string, sent = 4): void {
  replaceStream(file, (path) => {
    let pushed = false;
    return new Readable({
      read() {
        if (pushed) return;
        pushed = true;
        this.push(Buffer.alloc(sent));
        setImmediate(() => this.destroy(fsError('EIO', 'read', path)));
      },
    });
  });
}
