import { describe, it, expect } from 'vitest';
import { parseReleaseNotes, latestReleaseNote, parseBulletText } from './release-notes';

const SAMPLE = `# Castwright 1.7.0

- **It runs on a Mac now.** Apple Silicon is first-class.
- **Your whole cast can act.** Emotion-aware voices.

# Castwright 1.6.0

- **Update from inside the app.** In-app upgrade.

# Castwright 1.5.0 — the first full Castwright

- **Any book, performed by a full cast.** The core.
`;

describe('parseReleaseNotes', () => {
  it('splits the history into newest-first sections', () => {
    const notes = parseReleaseNotes(SAMPLE);
    expect(notes.map((n) => n.version)).toEqual(['1.7.0', '1.6.0', '1.5.0']);
  });

  it('captures the heading text and bullets per section', () => {
    const [first, , third] = parseReleaseNotes(SAMPLE);
    expect(first.heading).toBe('Castwright 1.7.0');
    expect(first.bullets).toHaveLength(2);
    expect(first.bullets[0]).toContain('It runs on a Mac now');
    expect(third.heading).toContain('the first full Castwright');
    expect(third.version).toBe('1.5.0');
  });

  it('latestReleaseNote returns the top (newest) section', () => {
    expect(latestReleaseNote(SAMPLE)?.version).toBe('1.7.0');
  });

  it('is empty for placeholder/empty input', () => {
    expect(parseReleaseNotes('')).toEqual([]);
    expect(latestReleaseNote('')).toBeNull();
    expect(parseReleaseNotes('# v9.9.9\n\nSee the GitHub release for details.')[0].bullets).toEqual(
      [],
    );
  });
});

describe('parseBulletText', () => {
  const link = (text: string, href: string) => ({ text, href });

  it('reads a link in plain text', () => {
    expect(parseBulletText('See [the guide](https://example.com/a#b) first.')).toEqual([
      {
        bold: false,
        parts: [
          { text: 'See ' },
          link('the guide', 'https://example.com/a#b'),
          { text: ' first.' },
        ],
      },
    ]);
  });

  it('reads a link inside a bold run, keeping the bold', () => {
    expect(parseBulletText('**Follow [the steps](http://example.com) first.** Then go.')).toEqual([
      {
        bold: true,
        parts: [{ text: 'Follow ' }, link('the steps', 'http://example.com'), { text: ' first.' }],
      },
      { bold: false, parts: [{ text: ' Then go.' }] },
    ]);
  });

  it('reads several links in one bullet, including parentheses in an address', () => {
    expect(
      parseBulletText('[a](https://a.example) and [b](https://b.example/x_(y))')[0].parts,
    ).toEqual([
      link('a', 'https://a.example'),
      { text: ' and ' },
      link('b', 'https://b.example/x_(y)'),
    ]);
  });

  it.each([
    '[x](javascript:alert(1))',
    '[x](INSTALL.md)',
    '[x](mailto:a@example.com)',
    '[x] (https://example.com)',
    '[x](https://example.com',
    '[x](https://exa mple.com)',
  ])('leaves %s as text', (text) => {
    expect(parseBulletText(text)).toEqual([{ bold: false, parts: [{ text }] }]);
  });
});
