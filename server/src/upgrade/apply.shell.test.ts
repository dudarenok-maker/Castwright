/* #5771 — only .cmd/.bat launchers need a shell on Windows. python.exe must not
   get one: cmd.exe would read the `>` and `<` in `onnxruntime-gpu>=1.26,<1.27`
   as redirection. */

import { describe, it, expect } from 'vitest';
import { needsShell } from './apply.js';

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
