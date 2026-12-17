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
  it('stacks in two columns by default and uses the six-column grid from sm up', () => {
    const { container } = render(<ExportQueueRow item={item()} />);
    const root = container.firstElementChild as HTMLElement;
    expect(root.classList.contains('grid-cols-[44px_1fr]')).toBe(true);
    expect(root.classList.contains('sm:grid-cols-[44px_1fr_120px_120px_140px_120px]')).toBe(true);
  });

  it('lets a failed row’s error reason wrap below sm and truncate from sm up', () => {
    render(<ExportQueueRow item={item({ status: 'failed', errorReason: 'Build failed.' })} />);
    const reason = screen.getByText('Build failed.');
    expect(reason.classList.contains('whitespace-normal')).toBe(true);
    expect(reason.classList.contains('break-words')).toBe(true);
    expect(reason.classList.contains('sm:truncate')).toBe(true);
    expect(reason.classList.contains('truncate')).toBe(false);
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
