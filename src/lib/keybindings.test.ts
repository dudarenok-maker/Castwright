/* fe-2 keybindings — key normalisation + the global-shortcut hook. */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderHook, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  normalizeKeyEvent,
  isTextEntryTarget,
  formatKeyLabel,
  useKeyBinding,
} from './keybindings';

function press(opts: KeyboardEventInit, target: EventTarget = window): void {
  const e = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...opts });
  target.dispatchEvent(e);
}

afterEach(() => {
  document.body.innerHTML = '';
});

describe('normalizeKeyEvent', () => {
  it('maps the space bar to "Space"', () => {
    expect(normalizeKeyEvent(new KeyboardEvent('keydown', { code: 'Space', key: ' ' }))).toBe('Space');
  });
  it('uppercases a single letter so k and K bind alike', () => {
    expect(normalizeKeyEvent(new KeyboardEvent('keydown', { key: 'k' }))).toBe('K');
    expect(normalizeKeyEvent(new KeyboardEvent('keydown', { key: 'K' }))).toBe('K');
  });
  it('returns null for multi-char keys', () => {
    expect(normalizeKeyEvent(new KeyboardEvent('keydown', { key: 'Enter' }))).toBeNull();
  });
});

describe('isTextEntryTarget', () => {
  it('is true for inputs/textareas and false for a div', () => {
    expect(isTextEntryTarget(document.createElement('input'))).toBe(true);
    expect(isTextEntryTarget(document.createElement('textarea'))).toBe(true);
    expect(isTextEntryTarget(document.createElement('div'))).toBe(false);
  });
});

describe('formatKeyLabel', () => {
  it('passes through Space and letters', () => {
    expect(formatKeyLabel('Space')).toBe('Space');
    expect(formatKeyLabel('K')).toBe('K');
  });
});

describe('useKeyBinding', () => {
  it('fires the handler on the bound key', () => {
    const handler = vi.fn();
    renderHook(() => useKeyBinding('Space', handler));
    press({ code: 'Space', key: ' ' });
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('rebinding makes the new key fire and the old key stop', () => {
    const handler = vi.fn();
    const { rerender } = renderHook(({ key }) => useKeyBinding(key, handler), {
      initialProps: { key: 'Space' },
    });
    rerender({ key: 'K' });
    press({ key: 'k' });
    expect(handler).toHaveBeenCalledTimes(1);
    press({ code: 'Space', key: ' ' }); // old binding no longer active
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('ignores keydown from a text-entry target', () => {
    const handler = vi.fn();
    renderHook(() => useKeyBinding('K', handler));
    const input = document.createElement('input');
    document.body.appendChild(input);
    press({ key: 'k' }, input);
    expect(handler).not.toHaveBeenCalled();
  });

  it('ignores modifier chords (Ctrl/Cmd+key stays free)', () => {
    const handler = vi.fn();
    renderHook(() => useKeyBinding('K', handler));
    press({ key: 'k', ctrlKey: true });
    press({ key: 'k', metaKey: true });
    expect(handler).not.toHaveBeenCalled();
  });

  it('does not bind when disabled', () => {
    const handler = vi.fn();
    renderHook(() => useKeyBinding('Space', handler, false));
    press({ code: 'Space', key: ' ' });
    expect(handler).not.toHaveBeenCalled();
  });
});

describe('useKeyBinding: Space on a control (#7005)', () => {
  /* A chapter in the player: `play` is the shortcut, `press` is the focused control. */
  function setup(html: string, key = 'Space') {
    document.body.innerHTML = `<p>page</p><button id="before">before</button>${html}`;
    const play = vi.fn();
    const press = vi.fn();
    const control = document.getElementById('c') as HTMLElement;
    control.addEventListener('click', press);
    renderHook(() => useKeyBinding(key, play));
    const user = userEvent.setup();
    const tabTo = async () => {
      document.getElementById('before')!.focus();
      await user.tab();
      expect(control).toHaveFocus();
    };
    return { play, press, control, user, tabTo };
  }

  const controls: [string, string][] = [
    ['a button', '<button id="c">x</button>'],
    ['a switch', '<button id="c" role="switch" aria-checked="false">x</button>'],
    ['a menu entry', '<button id="c" role="menuitem">x</button>'],
    ['a checkbox', '<input id="c" type="checkbox">'],
    ['a radio', '<input id="c" type="radio">'],
    ['an input button', '<input id="c" type="button" value="x">'],
    ['a summary', '<details><summary id="c">x</summary></details>'],
  ];

  it.each(controls)('%s reached with Tab takes Space', async (_, html) => {
    const { play, user, tabTo, control } = setup(html);
    await tabTo();
    const event = new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true });
    control.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
    await user.keyboard(' ');
    expect(play).not.toHaveBeenCalled();
  });

  it.each(controls)('%s clicked with the mouse leaves Space to the player', async (_, html) => {
    const { play, press, user } = setup(html);
    await user.click(document.getElementById('c')!);
    press.mockClear();
    await user.keyboard(' ');
    expect(play).toHaveBeenCalledTimes(1);
    expect(press).not.toHaveBeenCalled();
  });

  it('a tap leaves Space to the player', async () => {
    const { play, press, user, control } = setup('<button id="c">x</button>');
    await user.pointer({ keys: '[TouchA]', target: control });
    press.mockClear();
    await user.keyboard(' ');
    expect(play).toHaveBeenCalledTimes(1);
    expect(press).not.toHaveBeenCalled();
  });

  it('a right press, which has no click, leaves Space to the player', async () => {
    const { play, press, user, control } = setup('<button id="c">x</button>');
    await user.pointer({ keys: '[MouseRight]', target: control });
    await user.keyboard(' ');
    expect(play).toHaveBeenCalledTimes(1);
    expect(press).not.toHaveBeenCalled();
  });

  it('a mouse click on a button that was tabbed to gives Space back to the player', async () => {
    const { play, user, tabTo, control } = setup('<button id="c">x</button>');
    await tabTo();
    await user.click(control);
    await user.keyboard(' ');
    expect(play).toHaveBeenCalledTimes(1);
  });

  it('a button tabbed to after a click takes Space', async () => {
    const { play, press, user, control } = setup('<button id="c">x</button>');
    await user.click(screen.getByText('page'));
    await user.tab();
    await user.tab();
    expect(control).toHaveFocus();
    await user.keyboard(' ');
    expect(press).toHaveBeenCalledTimes(1);
    expect(play).not.toHaveBeenCalled();
  });

  it('a clicked button stays the player\'s when the focus leaves the window and returns', async () => {
    const { play, user, control } = setup('<button id="c">x</button>');
    await user.click(control);
    await user.keyboard(' ');
    control.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    await user.keyboard(' ');
    expect(play).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['with the keyboard', true],
    ['with the mouse', false],
  ])('a button a script focuses follows an opener used %s', async (_, byKey) => {
    const { play, press, user, control } = setup('<button id="c">Cancel</button>');
    const opener = document.getElementById('before')!;
    opener.addEventListener('click', () => control.focus());
    await user.click(screen.getByText('page'));
    if (byKey) {
      await user.tab();
      await user.keyboard('{Enter}');
    } else await user.click(opener);
    expect(control).toHaveFocus();
    await user.keyboard(' ');
    expect(press).toHaveBeenCalledTimes(byKey ? 1 : 0);
    expect(play).toHaveBeenCalledTimes(byKey ? 0 : 1);
  });

  it('keeps play/pause on a link reached with Tab', async () => {
    const { play, user, tabTo } = setup('<a id="c" href="#x" role="menuitem">x</a>');
    await tabTo();
    await user.keyboard(' ');
    expect(play).toHaveBeenCalledTimes(1);
  });

  it('keeps play/pause on a disabled button, and with the button removed', async () => {
    const { play, user, tabTo, control } = setup('<button id="c">x</button>');
    await tabTo();
    (control as HTMLButtonElement).disabled = true;
    press({ key: ' ' }, control); // user-event sends a disabled button no key
    expect(play).toHaveBeenCalledTimes(1);
    control.remove();
    await user.keyboard(' ');
    expect(play).toHaveBeenCalledTimes(2);
  });

  it('still skips a text field and a select', () => {
    const { play, control } = setup('<select id="c"></select>');
    press({ code: 'Space', key: ' ' }, control);
    expect(play).not.toHaveBeenCalled();
  });

  it('a binding other than Space fires on a button however it was reached', async () => {
    const { play, user, tabTo, control } = setup('<button id="c">x</button>', 'K');
    await tabTo();
    await user.keyboard('k');
    await user.click(control);
    await user.keyboard('k');
    expect(play).toHaveBeenCalledTimes(2);
  });

  it('a binding other than Space still skips a checkbox', async () => {
    const { play, user, tabTo } = setup('<input id="c" type="checkbox">', 'K');
    await tabTo();
    await user.keyboard('k');
    expect(play).not.toHaveBeenCalled();
  });

  /* A `div role="button"` has no native press: its own handler looks at `defaultPrevented`. */
  it('marks the Space it takes before a custom button sees it', async () => {
    const { play, user, control } = setup('<div id="c" role="button" tabindex="0">x</div>');
    const seen: boolean[] = [];
    control.addEventListener('keydown', (e) => seen.push(e.defaultPrevented));
    await user.click(control);
    await user.keyboard(' ');
    expect(seen).toEqual([true]);
    expect(play).toHaveBeenCalledTimes(1);
    await user.tab({ shift: true });
    await user.tab();
    await user.keyboard(' ');
    expect(seen.at(-1)).toBe(false);
    expect(play).toHaveBeenCalledTimes(1);
  });
});
