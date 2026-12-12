/* #5771 — only .cmd/.bat launchers need a shell on Windows. python.exe must not
   get one: cmd.exe would read the `>` and `<` in `onnxruntime-gpu>=1.26,<1.27`
   as redirection. */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';

describe('needsShell', () => {
  it.each([
    ['C:\\x\\venv\\Scripts\\python.exe', 'win32', false],
    ['npm.cmd', 'win32', true],
    ['NPM.CMD', 'win32', true],
    ['setup.bat', 'win32', true],
    ['npm', 'linux', false],
    ['python', 'linux', false],
    ['npm.cmd', 'linux', false],
  ] as const)('needsShell(%s, %s) === %s', (cmd, platform, expected) => {
    expect(needsShell(cmd, platform)).toBe(expected);
  });
});

/* Call-site wiring: `run()` is where `needsShell` is consumed, so pin the
   options it actually hands to `spawn`. Reverting `run` to `shell: isWin()`
   turns the python.exe case red. */
const spawnMock = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn: spawnMock,
}));

import { needsShell, run } from './apply.js';

const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
afterEach(() => {
  Object.defineProperty(process, 'platform', realPlatform);
  spawnMock.mockReset();
});

function fakeChild() {
  const c = new EventEmitter();
  queueMicrotask(() => c.emit('exit', 0));
  return c;
}

describe('run() spawn options (win32)', () => {
  it('spawns python.exe with shell:false and a <1.27 range as one argument; npm.cmd with shell:true', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    spawnMock.mockImplementation(fakeChild);
    const range = 'onnxruntime-gpu>=1.26,<1.27';
    await run('C:\\v\\Scripts\\python.exe', ['-m', 'pip', 'install', range], 'C:\\rel');
    await run('npm.cmd', ['ci'], 'C:\\rel');
    const [py, npm] = spawnMock.mock.calls;
    expect(py[2]).toMatchObject({ shell: false });
    expect(py[1]).toContain(range);
    expect(npm[2]).toMatchObject({ shell: true });
  });
});
