/* fe-2 keybindings — key normalisation + the global-shortcut hook. */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { fireEvent, renderHook, screen } from '@testing-library/react';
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

  /* The shortcut never took an input's Space; it still does not, however the input got it. */
  it.each(['checkbox', 'radio', 'button'])('an input %s keeps Space after a click', async (type) => {
    const { play, press: pressed, user, control } = setup(`<input id="c" type="${type}">`);
    await user.click(control);
    pressed.mockClear();
    await user.keyboard(' ');
    expect(play).not.toHaveBeenCalled();
    expect(pressed).toHaveBeenCalledTimes(1);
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

  /* The opener is clicked, what it opens takes the focus, and Escape hands the focus back. */
  it('a focus given back after Escape leaves a clicked button to the player', async () => {
    const { play, press: pressed, user, control } = setup('<button id="c">x</button><input id="in">');
    const field = document.getElementById('in')!;
    control.addEventListener('click', () => field.focus());
    field.addEventListener('keydown', (e) => e.key === 'Escape' && control.focus());
    await user.click(control);
    await user.keyboard('{Escape}');
    expect(control).toHaveFocus();
    await user.keyboard(' ');
    expect(play).toHaveBeenCalledTimes(1);
    expect(pressed).toHaveBeenCalledTimes(1);
  });

  it('Tab back to a clicked button counts, after the focus went to nothing', async () => {
    const { play, press: pressed, user, control } = setup('<button id="c">x</button><p>after</p>');
    await user.click(control);
    await user.click(screen.getByText('after'));
    await user.tab({ shift: true }); // back from the text after it, with nothing focused between
    expect(control).toHaveFocus();
    pressed.mockClear();
    await user.keyboard(' ');
    expect(pressed).toHaveBeenCalledTimes(1);
    expect(play).not.toHaveBeenCalled();
  });

  it('an arrow key that moves the focus counts as the keyboard', async () => {
    const { play, press: pressed, user, control } = setup('<button id="c">x</button>');
    await user.click(control);
    const before = document.getElementById('before')!;
    before.addEventListener('keydown', (e) => e.key === 'ArrowDown' && control.focus());
    await user.click(before);
    await user.keyboard('{ArrowDown}');
    pressed.mockClear();
    await user.keyboard(' ');
    expect(pressed).toHaveBeenCalledTimes(1);
    expect(play).not.toHaveBeenCalled();
  });

  /* A scrollbar drag or a touch scroll: a press that leaves the focus where it is. */
  it('a press elsewhere clears nothing, also when the window then leaves and returns', async () => {
    const { play, press: pressed, user, tabTo, control } = setup('<button id="c">x</button>');
    await tabTo();
    fireEvent.pointerDown(document.body);
    await user.keyboard(' ');
    fireEvent.pointerDown(document.body);
    fireEvent.blur(window);
    control.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    await user.keyboard(' ');
    expect(pressed).toHaveBeenCalledTimes(2);
    expect(play).not.toHaveBeenCalled();
  });

  it('records a press that the pressed element stops', async () => {
    const { play, user, tabTo, control } = setup('<button id="c">x</button>');
    await tabTo();
    control.addEventListener('pointerdown', (e) => e.stopPropagation());
    await user.click(control);
    await user.keyboard(' ');
    expect(play).toHaveBeenCalledTimes(1);
  });

  /* A drag handle presses itself in its own key handler, and skips a prevented event. */
  it('marks the Space it takes before a native button with a key handler sees it', async () => {
    const { user, control } = setup('<button id="c">x</button>');
    const seen: boolean[] = [];
    control.addEventListener('keydown', (e) => seen.push(e.defaultPrevented));
    await user.click(control);
    await user.keyboard(' ');
    expect(seen).toEqual([true]);
  });

  /* Picked up with Enter after a click: the drag library drops on Space whatever we do. */
  it('leaves Space to a control in the middle of a drag', async () => {
    const { play, user, control } = setup(
      '<button id="c" aria-roledescription="sortable">x</button>',
    );
    await user.click(control);
    control.setAttribute('aria-pressed', 'true');
    /* The drop is over before the shortcut's listener runs. */
    control.addEventListener('keydown', () => control.removeAttribute('aria-pressed'));
    await user.keyboard(' ');
    expect(play).not.toHaveBeenCalled();
    await user.keyboard(' ');
    expect(play).toHaveBeenCalledTimes(1);
  });

  /* A click elsewhere takes the focus from a picked-up handle; Space still drops it. */
  it('leaves Space to a drag that the focus has left', async () => {
    const { play, user } = setup('<button id="c" aria-roledescription="sortable">x</button>');
    const handle = document.getElementById('c')!;
    handle.setAttribute('aria-pressed', 'true');
    await user.click(screen.getByText('page'));
    await user.keyboard(' ');
    expect(play).not.toHaveBeenCalled();
    handle.removeAttribute('aria-pressed');
    await user.keyboard(' ');
    expect(play).toHaveBeenCalledTimes(1);
  });

  /* Opened with the mouse, Tab inside it, Escape: the Escape ends what Tab started. */
  it('a key other than Tab or an arrow ends what Tab started', async () => {
    const { play, press: pressed, user, control } = setup('<button id="c">x</button><input id="in">');
    const field = document.getElementById('in')!;
    await user.click(control);
    await user.tab();
    expect(field).toHaveFocus();
    field.addEventListener('keydown', (e) => e.key === 'Escape' && control.focus());
    await user.keyboard('{Escape}');
    expect(control).toHaveFocus();
    pressed.mockClear();
    await user.keyboard(' ');
    expect(play).toHaveBeenCalledTimes(1);
    expect(pressed).not.toHaveBeenCalled();
  });

  it('a press on what is inside a button counts as a press on the button', async () => {
    const { play, user, tabTo } = setup('<button id="c"><span>icon</span></button>');
    await tabTo();
    await user.click(screen.getByText('icon'));
    await user.keyboard(' ');
    expect(play).toHaveBeenCalledTimes(1);
  });

  it('a link with a role keeps Space for its own handler', async () => {
    const { play, user, tabTo } = setup('<a id="c" href="#x" role="menuitem">x</a>');
    await tabTo();
    await user.keyboard(' ');
    expect(play).not.toHaveBeenCalled();
  });

  it('keeps play/pause on a link reached with Tab', async () => {
    const { play, user, tabTo } = setup('<a id="c" href="#x">x</a>');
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
