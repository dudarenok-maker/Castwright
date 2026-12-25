// The manual runtime steps must name the Python the sidecar accepts (#433).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (path) => readFileSync(join(ROOT, path), 'utf8');

/** `cp312` -> `3.12`. */
const wanted = read('server/tts-sidecar/python-tag.txt')
  .trim()
  .replace(/^cp(\d)(\d+)$/, '$1.$2');

for (const path of ['src/components/venv-bootstrap.tsx', 'server/tts-sidecar/start.sh']) {
  test(`${path} asks for Python ${wanted}`, () => {
    const named = [...read(path).matchAll(/(?:\bPython |\bpython|\bpy -)(3\.\d+)/g)].map((m) => m[1]);
    assert.ok(named.length > 0, 'no Python version is named');
    assert.deepEqual([...new Set(named)], [wanted]);
  });
}
