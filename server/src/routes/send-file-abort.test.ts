import { describe, it, expect } from 'vitest';
import type { Request, Response } from '../http.js';
import { isClientAbort } from './send-file-abort.js';

const req = (over: object = {}) => ({ socket: { destroyed: false }, ...over }) as unknown as Request;
const res = (over: object = {}) => ({ destroyed: false, ...over }) as unknown as Response;

describe('isClientAbort', () => {
  it('treats Express ECONNABORTED / "Request aborted" as an abort', () => {
    const e = Object.assign(new Error('Request aborted'), { code: 'ECONNABORTED' });
    expect(isClientAbort(e, req(), res())).toBe(true);
    expect(isClientAbort(new Error('Request aborted'), req(), res())).toBe(true);
    expect(isClientAbort(Object.assign(new Error('x'), { code: 'ECONNABORTED' }), req(), res())).toBe(true);
  });

  it('treats a status-less socket error (EPIPE / ETIMEDOUT) with the socket gone as an abort', () => {
    /* The callback state of a real mid-stream socket error: req.aborted and
       res.destroyed are still false, only the socket is destroyed. */
    const sockGone = req({ aborted: false, socket: { destroyed: true } });
    for (const code of ['EPIPE', 'ETIMEDOUT']) {
      const e = Object.assign(new Error(`write ${code}`), { code });
      expect(isClientAbort(e, sockGone, res())).toBe(true);
    }
  });

  it('does not treat a status-less error on a live socket as an abort', () => {
    const e = Object.assign(new Error('EISDIR'), { code: 'EISDIR' });
    expect(isClientAbort(e, req(), res())).toBe(false);
  });

  it('a real status wins over an abort code (ECONNABORTED + 500 is a failure)', () => {
    const e = Object.assign(new Error('read failed'), { code: 'ECONNABORTED', status: 500 });
    expect(isClientAbort(e, req(), res())).toBe(false);
  });

  it('treats a status-less error on an aborted request or destroyed response as an abort', () => {
    expect(isClientAbort(new Error('boom'), req({ aborted: true }), res())).toBe(true);
    expect(isClientAbort(new Error('boom'), req(), res({ destroyed: true }))).toBe(true);
  });

  it('does not treat real send failures as aborts', () => {
    expect(isClientAbort(Object.assign(new Error('Not Found'), { status: 404 }), req(), res())).toBe(false);
    expect(
      isClientAbort(Object.assign(new Error('Forbidden'), { status: 403 }), req({ aborted: true }), res({ destroyed: true })),
    ).toBe(false);
    expect(isClientAbort(new Error('boom'), req(), res())).toBe(false);
    expect(isClientAbort(undefined, req(), res())).toBe(false);
  });
});
