import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { ExportQueueRow } from './export-queue-row';
import type { ExportQueueItem } from '../lib/types';

function item(overrides: Partial<ExportQueueItem> = {}): ExportQueueItem {
  return {
    id: 'exp_1',
    filename: 'book.srt',
    format: 'srt',
    size: '4 KB',
    status: 'done',
    timestamp: 'just now',
    destination: 'Downloaded',
    ...overrides,
  };
}

describe('ExportQueueRow — cancelling state (srv-96)', () => {
  it('shows "Cancelling…" with no progress bar and no Retry or Download button', () => {
    const { container } = render(
      <ExportQueueRow
        item={item({ status: 'cancelling', progress: 0.4 })}
        onDownload={() => {}}
        onRetry={() => {}}
      />,
    );
    expect(screen.getByText('Cancelling…')).toBeInTheDocument();
    expect(container.querySelector('.pulse-bar')).toBeNull();
    expect(screen.queryByTitle(/Retry/)).not.toBeInTheDocument();
    expect(screen.queryByTitle(/Download/)).not.toBeInTheDocument();
  });

  it('still draws the progress bar for a running row (guards the selector above)', () => {
    const { container } = render(
      <ExportQueueRow item={item({ status: 'in_progress', progress: 0.4 })} />,
    );
    expect(container.querySelector('.pulse-bar')).not.toBeNull();
  });
});

describe('ExportQueueRow — warning display (fs-52)', () => {
  it('shows the warning caption on a done row that has one', () => {
    render(
      <ExportQueueRow item={item({ warning: 'Could not verify staleness for some chapters.' })} />,
    );
    expect(screen.getByText(/Could not verify staleness/)).toBeInTheDocument();
  });

  it('falls back to the destination caption when there is no warning', () => {
    render(<ExportQueueRow item={item({ destination: 'Downloaded' })} />);
    expect(screen.getByText('Downloaded')).toBeInTheDocument();
  });

  it('prioritises errorReason over warning on a failed row (should never co-occur, but errorReason wins)', () => {
    render(
      <ExportQueueRow
        item={item({ status: 'failed', errorReason: 'Build failed.', warning: 'Ignored.' })}
      />,
    );
    expect(screen.getByText('Build failed.')).toBeInTheDocument();
    expect(screen.queryByText('Ignored.')).not.toBeInTheDocument();
  });
});

describe('ExportQueueRow — phone layout (#6016)', () => {
  /* The row keys its layout to its OWN container's width, not the viewport:
     the six-column grid needs 664px plus room for a title (120px), and the
     modal's job card is never wider than 624px. */
  const WIDE = '@[784px]:';

  it('is a size container whose grid stacks in two columns until the container fits six', () => {
    const { container } = render(<ExportQueueRow item={item()} />);
    const outer = container.firstElementChild as HTMLElement;
    expect(outer.classList.contains('@container')).toBe(true);
    const grid = outer.firstElementChild as HTMLElement;
    expect(grid.classList.contains('grid-cols-[44px_1fr]')).toBe(true);
    expect(grid.classList.contains(`${WIDE}grid-cols-[44px_1fr_120px_120px_140px_120px]`)).toBe(
      true,
    );
    for (const c of grid.classList) expect(c.startsWith('sm:')).toBe(false);
  });

  it('keys every column placement to the container, not the viewport', () => {
    const { container } = render(<ExportQueueRow item={item({ status: 'failed' })} />);
    expect(container.innerHTML).not.toMatch(/\bsm:/);
    expect(container.querySelectorAll(`[class~="${WIDE}col-start-auto"]`).length).toBe(1);
  });

  it('stacks to two lines: title and reason, then size, time, status and actions on one wrapping line', () => {
    const noop = () => {};
    render(<ExportQueueRow item={item({ status: 'done' })} onDownload={noop} onRemove={noop} />);
    const meta = screen.getByText('4 KB').parentElement as HTMLElement;
    for (const c of ['flex', 'flex-wrap', 'col-start-2', `${WIDE}contents`]) {
      expect(meta.classList.contains(c), c).toBe(true);
    }
    expect(meta.contains(screen.getByText('just now'))).toBe(true);
    expect(meta.contains(screen.getByText('Done'))).toBe(true);
    expect(meta.contains(screen.getByTitle('Download'))).toBe(true);
    expect(meta.contains(screen.getByTitle('Remove'))).toBe(true);
    expect(meta.contains(screen.getByText('book.srt'))).toBe(false);
  });

  it('lets a failed row’s error reason wrap while stacked and truncate once the grid applies', () => {
    render(<ExportQueueRow item={item({ status: 'failed', errorReason: 'Build failed.' })} />);
    const reason = screen.getByText('Build failed.');
    expect(reason.classList.contains('whitespace-normal')).toBe(true);
    expect(reason.classList.contains('break-words')).toBe(true);
    expect(reason.classList.contains(`${WIDE}truncate`)).toBe(true);
    expect(reason.classList.contains('truncate')).toBe(false);
  });

  it('lets a row’s warning caption wrap while stacked and truncate once the grid applies', () => {
    render(<ExportQueueRow item={item({ status: 'done', warning: 'Chapter 3 was skipped.' })} />);
    const warning = screen.getByText('Chapter 3 was skipped.');
    expect(warning.classList.contains('whitespace-normal')).toBe(true);
    expect(warning.classList.contains('break-words')).toBe(true);
    expect(warning.classList.contains(`${WIDE}truncate`)).toBe(true);
    expect(warning.classList.contains('truncate')).toBe(false);
  });

  const TOUCH = ['min-h-[44px]', 'min-w-[44px]', 'fine-pointer:min-h-0', 'fine-pointer:min-w-0'];
  const expectTouchTargets = (buttons: HTMLElement[]) => {
    expect(buttons.length).toBeGreaterThan(0);
    for (const b of buttons) for (const c of TOUCH) expect(b.classList.contains(c)).toBe(true);
  };

  it('gives every enabled action button a 44px touch target', () => {
    const noop = () => {};
    render(<ExportQueueRow item={item({ status: 'done' })} onDownload={noop} onRemove={noop} />);
    expectTouchTargets(screen.getAllByRole('button'));
    render(<ExportQueueRow item={item({ status: 'failed' })} onRetry={noop} onRemove={noop} />);
    expectTouchTargets([screen.getByTitle('Retry')]);
  });

  it('gives every disabled action button a 44px touch target', () => {
    render(<ExportQueueRow item={item({ status: 'done' })} />);
    render(<ExportQueueRow item={item({ status: 'failed' })} />);
    expectTouchTargets(screen.getAllByRole('button'));
  });
});

describe('ExportQueueRow — Remove only on a finished export (#6068)', () => {
  /* Remove only hides the row; it sends no DELETE, so on a running build it would
     leave the job working with nothing on screen. The footer Cancel covers it. */
  const noop = () => {};

  it.each(['in_progress', 'cancelling'] as const)('renders no Remove on a %s row', (status) => {
    render(<ExportQueueRow item={item({ status, progress: 0.4 })} onRemove={noop} />);
    expect(screen.queryByTitle(/Remove/)).not.toBeInTheDocument();
  });

  it('renders no Remove on a running row with no handler either (no greyed-out stub)', () => {
    render(<ExportQueueRow item={item({ status: 'in_progress', progress: 0.4 })} />);
    expect(screen.queryByTitle(/Remove/)).not.toBeInTheDocument();
  });

  it.each(['done', 'failed'] as const)('still renders an enabled Remove on a %s row', (status) => {
    render(<ExportQueueRow item={item({ status })} onRemove={noop} />);
    expect(screen.getByTitle('Remove')).toBeEnabled();
  });
});

describe('ExportQueueRow — format badge (#6806)', () => {
  it('draws the peach M4A badge in on-peach text', () => {
    render(<ExportQueueRow item={item({ format: 'm4a' })} />);
    expect(screen.getByText('M4A')).toHaveClass('text-on-peach');
    expect(screen.getByText('M4A')).not.toHaveClass('text-white');
  });

  it('keeps white on the darker badges', () => {
    render(<ExportQueueRow item={item({ format: 'm4b' })} />);
    expect(screen.getByText('M4B')).toHaveClass('text-white');
  });
});
