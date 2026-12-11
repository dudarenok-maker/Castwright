import { describe, it, expect } from 'vitest';
import type { Request, Response } from '../http.js';
import { isClientAbort } from './send-file-abort.js';

const req = (over: object = {}) => ({ ...over }) as unknown as Request;
const res = (over: object = {}) => ({ destroyed: false, ...over }) as unknown as Response;

describe('isClientAbort', () => {
  it('treats Express ECONNABORTED / "Request aborted" as an abort', () => {
    const e = Object.assign(new Error('Request aborted'), { code: 'ECONNABORTED' });
    expect(isClientAbort(e, req(), res())).toBe(true);
    expect(isClientAbort(new Error('Request aborted'), req(), res())).toBe(true);
    expect(isClientAbort(Object.assign(new Error('x'), { code: 'ECONNABORTED' }), req(), res())).toBe(true);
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
