// Dialog semantics for the shared confirm/info prompt (#5997).

import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { ConfirmDialog } from './confirm-dialog';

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
