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

describe('ConfirmDialog — takesKeyboard (#7018)', () => {
  function Host({
    onClose = () => {},
    onConfirm = () => {},
  }: {
    onClose?: () => void;
    onConfirm?: () => void;
  }) {
    const [open, setOpen] = useState(false);
    return (
      <>
        <button onClick={() => setOpen(true)}>Ask</button>
        <ConfirmDialog
          open={open}
          takesKeyboard
          title="Sure?"
          body="Body."
          confirmLabel="Do it"
          onConfirm={() => {
            onConfirm();
            setOpen(false);
          }}
          onClose={() => {
            onClose();
            setOpen(false);
          }}
        />
        {/* Something behind the dialog on both sides, for Tab to escape to. */}
        <button>After</button>
      </>
    );
  }
  const ask = async (user: ReturnType<typeof userEvent.setup>) => {
    screen.getByRole('button', { name: 'Ask' }).focus();
    await user.keyboard('{Enter}');
  };
  const button = (name: string) => screen.getByRole('button', { name });

  it('focuses Cancel', async () => {
    const user = userEvent.setup();
    render(<Host />);
    await ask(user);
    expect(button('Cancel')).toHaveFocus();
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
    /* Closed, it takes no key any more. */
    window.addEventListener('keydown', behind);
    await user.keyboard('{Escape}');
    window.removeEventListener('keydown', behind);
    expect(behind).toHaveBeenCalledTimes(1);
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
    /* From the page, after a click on the dialog's text. */
    inside[2].blur();
    await user.tab();
    expect(inside[0]).toHaveFocus();
    inside[0].blur();
    await user.tab({ shift: true });
    expect(inside[2]).toHaveFocus();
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

describe('ConfirmDialog — without takesKeyboard (#7018)', () => {
  it('leaves a text field its focus and keys when it opens by itself', async () => {
    const onPrimaryAction = vi.fn();
    const onClose = vi.fn();
    const user = userEvent.setup();
    const page = (open: boolean) => (
      <>
        <input aria-label="Title" />
        <ConfirmDialog
          open={open}
          title="Done"
          body="x"
          primaryLabel="Analyse now"
          onPrimaryAction={onPrimaryAction}
          onClose={onClose}
        />
      </>
    );
    const { rerender } = render(page(false));
    const field = screen.getByRole('textbox', { name: 'Title' });
    await user.type(field, 'Solway');
    rerender(page(true));
    await user.keyboard(' Bay{Escape}');
    expect(field).toHaveFocus();
    expect(field).toHaveValue('Solway Bay');
    expect(onPrimaryAction).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('counts both of two quick clicks on a checkbox in the body', () => {
    const onChange = vi.fn();
    render(
      <ConfirmDialog
        open
        title="Sure?"
        body={<input type="checkbox" onChange={onChange} />}
        confirmLabel="Do it"
        onClose={() => {}}
      />,
    );
    fireEvent.click(screen.getByRole('checkbox'), { detail: 1 });
    fireEvent.click(screen.getByRole('checkbox'), { detail: 2 });
    expect(onChange).toHaveBeenCalledTimes(2);
  });
});
