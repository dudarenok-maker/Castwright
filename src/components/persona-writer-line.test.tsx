/* #6222 — "Voice descriptions: <label>" (or why there is none) where a design starts. */
import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { PersonaWriterLine } from './persona-writer-line';
import { localWriter, noWriter } from '../test/persona-writers';

describe('PersonaWriterLine', () => {
  it('names the writer the server reports', () => {
    render(<PersonaWriterLine writer={localWriter} />);
    expect(screen.getByTestId('persona-writer-line')).toHaveTextContent(
      'Voice descriptions: Ollama, qwen3.5:4b',
    );
  });

  it('shows the problem text when there is no writer', () => {
    render(<PersonaWriterLine writer={noWriter} />);
    expect(screen.getByTestId('persona-writer-line').textContent).toBe(noWriter.problem);
  });

  it('renders nothing until the server has answered', () => {
    const { container } = render(<PersonaWriterLine writer={undefined} />);
    expect(container).toBeEmptyDOMElement();
  });
});
