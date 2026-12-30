import { afterEach, describe, expect, it, vi } from 'vitest';
import { lockPage } from './page-lock';

const tick = () => new Promise((r) => setTimeout(r, 0));
const add = (tag = 'div') => document.body.appendChild(document.createElement(tag));
const press = (init: KeyboardEventInit) => {
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
  document.body.dispatchEvent(event);
  return event;
};

describe('lockPage (#6866)', () => {
  let unlock = () => {};
  afterEach(() => {
    unlock();
    document.body.replaceChildren();
  });

  it('makes everything under body inert, what is added later too, except the cover', async () => {
    const app = add();
    const closed = add();
    closed.setAttribute('inert', '');
    unlock = lockPage();
    const portal = add();
    const cover = document.createElement('div');
    cover.setAttribute('data-page-lock-cover', '');
    document.body.appendChild(cover);
    await tick();

    expect([app, portal].map((el) => el.hasAttribute('inert'))).toEqual([true, true]);
    expect(cover.hasAttribute('inert')).toBe(false);
    unlock();
    expect([app, portal].map((el) => el.hasAttribute('inert'))).toEqual([false, false]);
    expect(closed.hasAttribute('inert')).toBe(true);
    const after = add();
    await tick();
    expect(after.hasAttribute('inert')).toBe(false);
  });

  it('swallows keys before any shortcut, and leaves browser chords their default', () => {
    const onWindow = vi.fn();
    const onDocument = vi.fn();
    window.addEventListener('keydown', onWindow);
    document.addEventListener('keydown', onDocument);
    unlock = lockPage();

    expect(press({ key: ' ' }).defaultPrevented).toBe(true);
    expect(press({ key: 'Tab' }).defaultPrevented).toBe(true);
    expect(press({ key: 'r', ctrlKey: true }).defaultPrevented).toBe(false);
    expect(press({ key: 'F5' }).defaultPrevented).toBe(false);
    expect(onWindow).not.toHaveBeenCalled();
    expect(onDocument).not.toHaveBeenCalled();
    unlock();
    press({ key: ' ' });
    expect(onWindow).toHaveBeenCalledTimes(1);
    expect(onDocument).toHaveBeenCalledTimes(1);
    window.removeEventListener('keydown', onWindow);
    document.removeEventListener('keydown', onDocument);
  });

  it('asks before the page is left, only while locked', () => {
    const asked = () => {
      const event = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };
    unlock = lockPage();
    expect(asked()).toBe(true);
    unlock();
    expect(asked()).toBe(false);
  });

  it('takes the focus away and gives it back', async () => {
    const field = add('input') as HTMLInputElement;
    const blurred = vi.fn();
    field.addEventListener('blur', blurred);
    field.focus();
    unlock = lockPage();

    expect(blurred).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(document.body);
    unlock();
    await tick();
    expect(document.activeElement).toBe(field);
  });
});
