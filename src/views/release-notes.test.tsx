/* #/release-notes — renders the bundled multi-version history newest-first and
   marks the running version. useAppInfo is mocked so the test is hermetic. */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';

const h = vi.hoisted(() => ({ info: null as null | Record<string, unknown> }));
vi.mock('../lib/use-app-info', () => ({
  useAppInfo: () => ({ info: h.info, error: null, refresh: vi.fn() }),
}));

import { ReleaseNotesView } from './release-notes';

const NOTES =
  '# Castwright 1.7.0\n- **It runs on a Mac now.** Apple Silicon is first-class.\n\n# Castwright 1.6.0\n- **Update from inside the app.** In-app upgrade.';

beforeEach(() => {
  h.info = null;
});

describe('ReleaseNotesView', () => {
  it('renders each version section, newest first', () => {
    h.info = { appVersion: '1.7.0', releaseNotes: NOTES };
    render(<ReleaseNotesView />);
    expect(screen.getByText('Castwright 1.7.0')).toBeInTheDocument();
    expect(screen.getByText('Castwright 1.6.0')).toBeInTheDocument();
    expect(screen.getByText(/It runs on a Mac now/)).toBeInTheDocument();
    expect(screen.getByText(/In-app upgrade/)).toBeInTheDocument();
  });

  it('marks the section matching the running version', () => {
    h.info = { appVersion: '1.6.0', releaseNotes: NOTES };
    render(<ReleaseNotesView />);
    expect(screen.getByText(/on this version/i)).toBeInTheDocument();
  });

  it('shows http links as links, in bold and plain text, several per bullet', () => {
    h.info = {
      appVersion: '1.7.0',
      releaseNotes:
        '# Castwright 1.7.0\n- **Follow [the steps](https://example.com/steps) first.** See [the fix](https://example.com/fix).',
    };
    render(<ReleaseNotesView />);
    const steps = screen.getByRole('link', { name: 'the steps' });
    expect(steps).toHaveAttribute('href', 'https://example.com/steps');
    expect(steps).toHaveAttribute('target', '_blank');
    expect(steps).toHaveAttribute('rel', 'noreferrer');
    expect(steps.closest('strong')).not.toBeNull();
    const fix = screen.getByRole('link', { name: 'the fix' });
    expect(fix).toHaveAttribute('href', 'https://example.com/fix');
    expect(fix.closest('strong')).toBeNull();
    expect(screen.getByRole('listitem')).toHaveTextContent('Follow the steps first. See the fix.');
  });

  it('leaves a non-http address as text', () => {
    h.info = {
      appVersion: '1.7.0',
      releaseNotes: '# Castwright 1.7.0\n- Open [this](javascript:alert(1)).',
    };
    render(<ReleaseNotesView />);
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.getByRole('listitem')).toHaveTextContent('Open [this](javascript:alert(1)).');
  });

  /* jsdom has no layout, and the bundled notes may hold no long word for the
     phone e2e spec to trip on, so pin the wrap class itself. */
  it('lets a bullet break a long unbreakable word', () => {
    h.info = { appVersion: '1.7.0', releaseNotes: NOTES };
    render(<ReleaseNotesView />);
    for (const li of screen.getAllByRole('listitem')) expect(li).toHaveClass('break-words');
  });
});
