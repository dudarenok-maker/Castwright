import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  applyOrtMarkerWrite, applyOrtMarkerDelete, planOrtSwap, writeOrtMarker,
  // @ts-expect-error — standalone install script ships no .d.ts; helpers are plain JS.
} from '../../tts-sidecar/scripts/install-ort.mjs';

const tmpDirs: string[] = [];
afterEach(() => {
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  tmpDirs.length = 0;
});
function mkTmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}

function venv(withGpuDist = false) {
  const root = mkTmp('venv-');
  const sp = join(root, 'Lib', 'site-packages');
  mkdirSync(sp, { recursive: true });
  if (withGpuDist) {
    const d = join(sp, 'onnxruntime_gpu-1.27.0.dist-info');
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, 'METADATA'), 'Metadata-Version: 2.1\nName: onnxruntime-gpu\nVersion: 1.27.0\n');
  }
  return { root, sp };
}

describe('applyOrtMarkerWrite', () => {
  it('writes the marker at the INSTALLED version', () => {
    const { root, sp } = venv(true);
    applyOrtMarkerWrite(root, planOrtSwap('nvidia', 'win32'));
    expect(existsSync(join(sp, 'onnxruntime-1.27.0.dist-info'))).toBe(true);
  });

  it('is a NO-OP when the plan says delete — a write on cpu has no ortPackage', () => {
    const { root, sp } = venv();
    applyOrtMarkerWrite(root, planOrtSwap('cpu', 'win32'));
    expect(existsSync(join(sp, 'onnxruntime-1.27.0.dist-info'))).toBe(false);
  });

  it('THROWS when the version cannot be read — never writes a guessed version', () => {
    const { root } = venv(false);
    expect(() => applyOrtMarkerWrite(root, planOrtSwap('nvidia', 'win32'))).toThrow(/version/i);
  });

  it('THROWS naming the venv dir when there is no site-packages at all', () => {
    const root = mkTmp('venv-'); // no Lib/site-packages created
    expect(() => applyOrtMarkerWrite(root, planOrtSwap('nvidia', 'win32'))).toThrow(
      new RegExp(root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
    );
  });
});

describe('applyOrtMarkerDelete', () => {
  it('removes our marker on a delete plan', () => {
    const { root, sp } = venv();
    writeOrtMarker(sp, '1.27.0');
    applyOrtMarkerDelete(root, planOrtSwap('cpu', 'win32'));
    expect(existsSync(join(sp, 'onnxruntime-1.27.0.dist-info'))).toBe(false);
  });

  it('also removes it on a SWAP plan — the failure path calls this before rethrowing', () => {
    const { root, sp } = venv(true);
    writeOrtMarker(sp, '1.27.0');
    applyOrtMarkerDelete(root, planOrtSwap('nvidia', 'win32'));
    expect(existsSync(join(sp, 'onnxruntime-1.27.0.dist-info'))).toBe(false);
  });

  it('never throws on a venv with no site-packages', () => {
    const root = mkTmp('venv-');
    expect(() => applyOrtMarkerDelete(root, planOrtSwap('cpu', 'win32'))).not.toThrow();
  });
});
