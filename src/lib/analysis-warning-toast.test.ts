import { describe, it, expect, vi } from 'vitest';
import {
  deliverNonStoryOverflowWarning,
  NONSTORY_OVERFLOW_WARNING_CODE,
  CONTEXT_WINDOW_TOO_SMALL_WARNING_CODE,
} from './analysis-warning-toast';

describe('deliverNonStoryOverflowWarning (#5801)', () => {
  it('context-window-too-small pushes a warn toast keyed by its code', () => {
    const dispatch = vi.fn();
    deliverNonStoryOverflowWarning(dispatch, { code: CONTEXT_WINDOW_TOO_SMALL_WARNING_CODE, message: 'too small' });
    expect(CONTEXT_WINDOW_TOO_SMALL_WARNING_CODE).toBe('context-window-too-small');
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch.mock.calls[0][0].payload).toMatchObject({
      kind: 'warn',
      message: 'too small',
      dedupeKey: 'context-window-too-small',
    });
  });

  it('the existing nonstory code is unchanged', () => {
    const dispatch = vi.fn();
    deliverNonStoryOverflowWarning(dispatch, { code: NONSTORY_OVERFLOW_WARNING_CODE, message: 'm' });
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch.mock.calls[0][0].payload).toMatchObject({
      kind: 'warn',
      message: 'm',
      dedupeKey: 'analyzer-reasoning-overflow-nonstory',
    });
  });

  it('an unknown code pushes nothing', () => {
    const dispatch = vi.fn();
    deliverNonStoryOverflowWarning(dispatch, { code: 'something-else', message: 'm' });
    expect(dispatch).not.toHaveBeenCalled();
  });
});
