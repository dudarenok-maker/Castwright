// Dialog semantics for the shared confirm/info prompt (#5997).

import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, renderHook, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ConfirmDialog } from './confirm-dialog';
import { useKeyBinding } from '../lib/keybindings';

describe('ConfirmDialog — dialog semantics (#5997)', () => {
  it('is a labelled modal dialog named by its title', () => {
    render(<ConfirmDialog open title="Delete this book?" body="Gone for good." onClose={() => {}} />);
    const dialog = screen.getByRole('dialog', { name: 'Delete this book?' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
  });

  it('renders nothing when closed', () => {
    render(<ConfirmDialog open={false} title="Delete this book?" body="x" onClose={() => {}} />);
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('ConfirmDialog — keyboard (#7018)', () => {
  function Host({
    onClose = () => {},
    onConfirm = () => {},
    info = false,
    disabled = false,
    afterClose,
  }: {
    onClose?: () => void;
    onConfirm?: () => void;
    info?: boolean;
    disabled?: boolean;
    afterClose?: () => void;
  }) {
    const [open, setOpen] = useState(false);
    const [gone, setGone] = useState(false);
    return (
      <>
        {!gone && <button onClick={() => setOpen(true)}>Ask</button>}
        <button onClick={() => setGone(true)}>Elsewhere</button>
        <ConfirmDialog
          open={open}
          title="Sure?"
          body="Body."
          confirmLabel={info ? undefined : 'Do it'}
          primaryDisabled={disabled}
          onConfirm={() => {
            onConfirm();
            setOpen(false);
          }}
          onClose={() => {
            onClose();
            setOpen(false);
            afterClose?.();
          }}
        />
      </>
    );
  }
  const ask = async (user: ReturnType<typeof userEvent.setup>) => {
    screen.getByRole('button', { name: 'Ask' }).focus();
    await user.keyboard('{Enter}');
  };
  const button = (name: string) => screen.getByRole('button', { name });

  it('focuses Cancel, and the only button in info mode', async () => {
    const user = userEvent.setup();
    const { unmount } = render(<Host />);
    await ask(user);
    expect(button('Cancel')).toHaveFocus();
    unmount();
    render(<Host info />);
    await ask(user);
    expect(button('OK')).toHaveFocus();
  });

  it('keeps the focus inside when the only button is disabled', async () => {
    const user = userEvent.setup();
    render(<Host info disabled />);
    await ask(user);
    expect(screen.getByRole('dialog')).toHaveFocus();
  });

  it('Escape does what Cancel does, once, and gives the focus back', async () => {
    const onClose = vi.fn();
    const onConfirm = vi.fn();
    const behind = vi.fn();
    window.addEventListener('keydown', behind);
    const user = userEvent.setup();
    render(<Host onClose={onClose} onConfirm={onConfirm} />);
    await ask(user);
    behind.mockClear();
    await user.keyboard('{Escape}');
    window.removeEventListener('keydown', behind);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
    /* What lies underneath does not close too. */
    expect(behind).not.toHaveBeenCalled();
    expect(button('Ask')).toHaveFocus();
  });

  it('Escape closes only the dialog opened last', async () => {
    const first = vi.fn();
    const second = vi.fn();
    const user = userEvent.setup();
    const { rerender } = render(<ConfirmDialog open title="One" body="x" onClose={first} />);
    rerender(
      <>
        <ConfirmDialog open title="One" body="x" onClose={first} />
        <ConfirmDialog open title="Two" body="x" onClose={second} />
      </>,
    );
    await user.keyboard('{Escape}');
    expect(second).toHaveBeenCalledTimes(1);
    expect(first).not.toHaveBeenCalled();
  });

  it('leaves Escape alone while the page is locked', () => {
    const onClose = vi.fn();
    const { container } = render(<ConfirmDialog open title="One" body="x" onClose={onClose} />);
    container.setAttribute('inert', '');
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
  });

  it('Tab and Shift+Tab stay inside', async () => {
    const user = userEvent.setup();
    render(<Host />);
    await ask(user);
    const inside = [button('Close'), button('Cancel'), button('Do it')];
    await user.tab();
    expect(inside[2]).toHaveFocus();
    await user.tab();
    expect(inside[0]).toHaveFocus();
    await user.tab({ shift: true });
    expect(inside[2]).toHaveFocus();
    /* From the panel itself, after a click on its text. */
    screen.getByRole('dialog').focus();
    await user.tab({ shift: true });
    expect(inside[2]).toHaveFocus();
  });

  it('leaves the focus where the caller put it on close', async () => {
    const user = userEvent.setup();
    render(<Host afterClose={() => button('Elsewhere').focus()} />);
    await ask(user);
    await user.keyboard('{Escape}');
    expect(button('Elsewhere')).toHaveFocus();
  });

  it('does not fail when the element that had the focus is gone', async () => {
    const user = userEvent.setup();
    render(<Host />);
    await ask(user);
    fireEvent.click(button('Elsewhere'));
    await user.keyboard('{Escape}');
    expect(document.body).toHaveFocus();
  });

  it('Space presses the focused button, not the play/pause shortcut', async () => {
    const playPause = vi.fn();
    renderHook(() => useKeyBinding('Space', playPause));
    const onClose = vi.fn();
    const user = userEvent.setup();
    render(<Host onClose={onClose} />);
    await ask(user);
    await user.keyboard(' ');
    expect(playPause).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('a held Enter or Space does not press the focused button', async () => {
    const user = userEvent.setup();
    render(<Host />);
    await ask(user);
    expect(fireEvent.keyDown(button('Cancel'), { key: 'Enter', repeat: true })).toBe(false);
    expect(fireEvent.keyDown(button('Cancel'), { key: ' ', repeat: true })).toBe(false);
    expect(fireEvent.keyDown(button('Cancel'), { key: 'Enter' })).toBe(true);
  });

  it('the second click of a double click presses nothing', async () => {
    const onClose = vi.fn();
    const onConfirm = vi.fn();
    const user = userEvent.setup();
    const { container } = render(<Host onClose={onClose} onConfirm={onConfirm} />);
    await ask(user);
    fireEvent.click(button('Do it'), { detail: 2 });
    fireEvent.click(container.querySelector('.bg-ink\\/40')!, { detail: 2 });
    expect(onConfirm).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(button('Do it'), { detail: 1 });
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });
});
