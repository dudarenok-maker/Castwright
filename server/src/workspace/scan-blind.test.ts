/* #5426 — the fail-closed listing primitive. No mocks: the error's shape is
   pure, and listDirsStrict is exercised against a real temp directory. */

import { describe, it, expect, afterAll, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Response } from 'express';
import { SCAN_BLIND_MESSAGE, ScanBlindError, listDirsStrict, refuseIfScanBlind } from './scan-blind.js';

describe('ScanBlindError', () => {
  it.each([
    'cannot list C:\\Users\\someone\\castwright-workspace\\books\\Author',
    '/home/someone/castwright-workspace/books/Author/Series vanished mid-scan',
    '',
  ])('keeps a fixed, path-free message whatever the detail (%j)', (detail) => {
    const cause = Object.assign(new Error('EPERM: operation not permitted, scandir'), { code: 'EPERM' });
    const e = new ScanBlindError(detail, { cause });
    expect(e.message).toBe(SCAN_BLIND_MESSAGE);
    if (detail) expect(e.message).not.toContain(detail);
    expect(e.message).not.toMatch(/castwright-workspace|books|EPERM/);
    expect(e.detail).toBe(detail);
    expect(e.cause).toBe(cause);
    expect(e.name).toBe('ScanBlindError');
    expect(e).toBeInstanceOf(Error);
    expect(e).toBeInstanceOf(ScanBlindError);
  });

  it('works without options (no cause)', () => {
    const e = new ScanBlindError('some folder vanished mid-scan');
    expect(e.message).toBe(SCAN_BLIND_MESSAGE);
    expect(e.detail).toBe('some folder vanished mid-scan');
    expect(e.cause).toBeUndefined();
  });
});

describe('listDirsStrict', () => {
  const root = mkdtempSync(join(tmpdir(), 'audiobook-scan-blind-test-'));
  afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

  it('lists the subdirectories of a real folder and skips files', () => {
    mkdirSync(join(root, 'Author One'));
    mkdirSync(join(root, 'Author Two'));
    writeFileSync(join(root, 'notes.txt'), 'not a folder');
    expect(listDirsStrict(root).sort()).toEqual(['Author One', 'Author Two']);
  });

  it('throws ScanBlindError, path only on .detail, for a folder that does not exist (not the library root)', () => {
    const missing = join(root, 'pruned-series');
    let caught: unknown;
    try {
      listDirsStrict(missing);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(ScanBlindError);
    const e = caught as ScanBlindError;
    expect(e.message).toBe(SCAN_BLIND_MESSAGE);
    expect(e.message).not.toContain(root);
    expect(e.detail).toBe(`cannot list ${missing}`);
    expect((e.cause as NodeJS.ErrnoException).code).toBe('ENOENT');
  });
});

describe('refuseIfScanBlind', () => {
  /* A minimal fake `res`: `status` chains, `json` records the body. */
  function fakeRes() {
    const res = { status: vi.fn(), json: vi.fn() };
    res.status.mockReturnValue(res);
    res.json.mockReturnValue(res);
    return res;
  }

  it('answers a retryable 409 with the fixed, path-free body and returns true', () => {
    const res = fakeRes();
    const silence = vi.spyOn(console, 'error').mockImplementation(() => {});
    const detail = 'cannot list C:\\Users\\someone\\castwright-workspace\\books\\Author';
    const e = new ScanBlindError(detail, { cause: Object.assign(new Error('EPERM'), { code: 'EPERM' }) });
    let answered: boolean;
    try {
      answered = refuseIfScanBlind(e, res as unknown as Response);
    } finally {
      silence.mockRestore();
    }
    expect(answered).toBe(true);
    expect(res.status).toHaveBeenCalledTimes(1);
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledTimes(1);
    expect(res.json.mock.calls[0][0]).toStrictEqual({ error: SCAN_BLIND_MESSAGE, code: 'scan_blind' });
    expect(JSON.stringify(res.json.mock.calls[0][0])).not.toContain('castwright-workspace');
  });

  it.each([
    ['a plain Error', () => new Error('boom')],
    [
      'a LockAcquisitionTimeoutError-like error',
      () =>
        Object.assign(new Error('withKeyLock: timed out after 30000ms waiting to acquire "cast:x"'), {
          name: 'LockAcquisitionTimeoutError',
        }),
    ],
    [
      'a look-alike that is not a ScanBlindError instance',
      () => Object.assign(new Error(SCAN_BLIND_MESSAGE), { name: 'ScanBlindError', detail: 'x' }),
    ],
    ['a non-Error value', () => 'EPERM'],
  ])('leaves %s to the caller: returns false and sends nothing', (_label, make) => {
    const res = fakeRes();
    expect(refuseIfScanBlind(make(), res as unknown as Response)).toBe(false);
    expect(res.status).not.toHaveBeenCalled();
    expect(res.json).not.toHaveBeenCalled();
  });
});
