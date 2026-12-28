/* ListenHeader — fs-2 language badge. Shown only for non-English books so the
   existing English library gets no new chrome. */

import { describe, it, expect, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { ListenHeader, ListenMetadataEditor } from './listen-header';
import type { EditableBookMeta } from '../../store/book-meta-slice';

const baseProps = {
  title: 'A Book',
  author: 'An Author',
  narratorName: null,
  voiceCount: 3,
  totalSec: 3600,
  chapterCount: 10,
  completedCount: 10,
  hasListenable: true,
  firstListenableId: 1,
  bookCoverGradient: ['#000', '#fff'] as [string, string],
  effectiveCoverUrl: null,
  coverLoadFailed: false,
  onCoverLoadFailed: vi.fn(),
  onChangeCover: vi.fn(),
  onPlayFromStart: vi.fn(),
  onOpenExportModal: vi.fn(),
  onOpenRestructure: vi.fn(),
  notes: null,
};

describe('ListenHeader — Wave 2 brand attribution', () => {
  it('renders "Full-cast audiobook · made with Castwright" below the credit line', () => {
    render(<ListenHeader {...baseProps} />);
    expect(screen.getByText('Full-cast audiobook · made with Castwright')).toBeInTheDocument();
  });
});

describe('ListenHeader — fs-2 language badge', () => {
  it('renders a Russian badge for a ru book', () => {
    render(<ListenHeader {...baseProps} language="ru" />);
    const badge = screen.getByTestId('listen-language-badge');
    expect(badge).toBeInTheDocument();
    expect(badge).toHaveTextContent('Russian');
  });

  it('hides the badge for an English book', () => {
    render(<ListenHeader {...baseProps} language="en" />);
    expect(screen.queryByTestId('listen-language-badge')).not.toBeInTheDocument();
  });

  it('hides the badge when language is absent (legacy)', () => {
    render(<ListenHeader {...baseProps} />);
    expect(screen.queryByTestId('listen-language-badge')).not.toBeInTheDocument();
  });
});

describe('ListenHeader — #4014 no listener-preview control', () => {
  it('renders the primary actions without a "Preview as listener" button', () => {
    render(<ListenHeader {...baseProps} />);
    expect(screen.getByTestId('open-export-modal')).toBeInTheDocument();
    expect(screen.queryByText(/preview as listener/i)).not.toBeInTheDocument();
  });
});

/* #5968 — an unusable cover URL renders the title fallback, not a src-less <img>. */
describe('ListenHeader — unusable cover URL (#5968)', () => {
  it.each(['blob:http://localhost/abc', 'javascript:alert(1)'])(
    'renders the cover-art title fallback and no <img> for %s',
    (effectiveCoverUrl) => {
      render(<ListenHeader {...baseProps} effectiveCoverUrl={effectiveCoverUrl} />);
      expect(screen.queryByTestId('listen-cover-art-image')).toBeNull();
      expect(
        within(screen.getByTestId('listen-cover-art')).getByRole('heading', { name: 'A Book' }),
      ).toBeInTheDocument();
    },
  );
});

/* #6424 — the server keeps the stored value for a blank title or author, so the
   editor refuses to save one, as Library Edit does. */
describe('ListenMetadataEditor — required fields (#6424)', () => {
  const meta = {
    title: 'A Book',
    author: 'An Author',
    series: '',
    narratorCredit: null,
    genre: null,
    publicationDate: null,
    description: null,
    notes: null,
  } satisfies EditableBookMeta;
  const save = (bookMeta: EditableBookMeta) => {
    render(
      <ListenMetadataEditor
        bookMeta={bookMeta}
        onEditField={vi.fn()}
        onCommit={vi.fn()}
        onCancel={vi.fn()}
        isDirty
        onReplaceCover={vi.fn()}
        onRegenerateCover={vi.fn()}
      />,
    );
    return screen.getByRole('button', { name: 'Save changes' });
  };

  it.each(['title', 'author'] as const)('refuses to save a blank %s', (field) => {
    expect(save({ ...meta, [field]: '   ' })).toBeDisabled();
  });

  it('saves with a blank series, which Library Edit allows', () => {
    expect(save(meta)).toBeEnabled();
  });
});
