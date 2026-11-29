import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { configureStore } from '@reduxjs/toolkit';
import { Provider } from 'react-redux';
import { voiceLibrarySlice } from '../../store/voice-library-slice';
import { MAX_CLONE_TRANSCRIPT_CHARS } from '../../lib/clone-transcript-limit';
import { CloneCapturePanel } from './clone-capture-panel';

const cloneVoiceSample = vi.fn().mockResolvedValue({ candidateId: 'cand-1', transcript: 'hi there', durationSeconds: 9, sampleRate: 24_000, qualityWarnings: [] });
vi.mock('../../lib/api', () => ({ api: { cloneVoiceSample: (...a: unknown[]) => cloneVoiceSample(...a), listVoiceLibrary: () => Promise.resolve({ voices: [] }) } }));

const wrap = (ui: React.ReactNode) => <Provider store={configureStore({ reducer: { voiceLibrary: voiceLibrarySlice.reducer } })}>{ui}</Provider>;
beforeEach(() => vi.clearAllMocks());

describe('CloneCapturePanel', () => {
  it('gates Continue until a sample AND consent are complete', async () => {
    const onReady = vi.fn();
    render(wrap(<CloneCapturePanel onReady={onReady} />));
    const cont = () => screen.getByRole('button', { name: /continue/i });
    expect(cont()).toBeDisabled();

    // upload a file → ingest
    const file = new File([new Uint8Array([1, 2, 3])], 's.wav', { type: 'audio/wav' });
    fireEvent.change(screen.getByLabelText(/upload/i), { target: { files: [file] } });
    await waitFor(() => expect(cloneVoiceSample).toHaveBeenCalled());

    // still gated — no consent yet
    expect(cont()).toBeDisabled();
    fireEvent.change(screen.getByLabelText(/person/i), { target: { value: 'Mum' } });
    fireEvent.click(screen.getByLabelText(/i attest/i));
    await waitFor(() => expect(cont()).toBeEnabled());

    fireEvent.click(cont());
    expect(onReady).toHaveBeenCalledWith(expect.objectContaining({ candidateId: 'cand-1', consent: expect.objectContaining({ personName: 'Mum' }) }));
  });

  /* #4874 review — a second capture while one is processing must not race the
     first: the label/input and the tabs are disabled while busy, and only the
     latest ingest's result is applied. */
  it('disables the file input and tabs while a sample is processing', async () => {
    let resolveA: (v: unknown) => void = () => {};
    cloneVoiceSample.mockImplementationOnce(() => new Promise((r) => { resolveA = r; }));
    render(wrap(<CloneCapturePanel onReady={vi.fn()} />));
    const input = screen.getByLabelText(/upload audio/i);
    expect(input).not.toBeDisabled();
    fireEvent.change(input, { target: { files: [new File([new Uint8Array([1])], 'a.wav', { type: 'audio/wav' })] } });
    await waitFor(() => expect(input).toBeDisabled());
    expect(screen.getByRole('tab', { name: 'Record' })).toBeDisabled();
    expect(screen.getByRole('tab', { name: 'Upload' })).toBeDisabled();
    resolveA({ candidateId: 'cand-a', transcript: 'a', durationSeconds: 1, sampleRate: 24_000, qualityWarnings: [] });
    await waitFor(() => expect(input).not.toBeDisabled());
  });

  it('keeps only the latest ingest when two overlap (B resolves before A)', async () => {
    const onReady = vi.fn();
    const resolvers: Array<(v: unknown) => void> = [];
    for (let i = 0; i < 2; i++) cloneVoiceSample.mockImplementationOnce(() => new Promise((r) => { resolvers.push(r); }));
    render(wrap(<CloneCapturePanel onReady={onReady} />));
    const input = screen.getByLabelText(/upload audio/i);
    const pick = (n: string) => fireEvent.change(input, { target: { files: [new File([new Uint8Array([1])], n, { type: 'audio/wav' })] } });
    pick('a.wav');
    await waitFor(() => expect(resolvers).toHaveLength(1));
    // A disabled input is not reachable from the UI, but a stale event must still be safe.
    (input as HTMLInputElement).disabled = false;
    pick('b.wav');
    await waitFor(() => expect(resolvers).toHaveLength(2));

    fireEvent.change(screen.getByLabelText(/person/i), { target: { value: 'Mum' } });
    fireEvent.click(screen.getByLabelText(/i attest/i));
    const cont = screen.getByRole('button', { name: /continue/i });

    resolvers[1]({ candidateId: 'cand-b', transcript: 'bee', durationSeconds: 1, sampleRate: 24_000, qualityWarnings: [] });
    await waitFor(() => expect(screen.getByLabelText('transcript')).toHaveValue('bee'));
    resolvers[0]({ candidateId: 'cand-a', transcript: 'ay', durationSeconds: 1, sampleRate: 24_000, qualityWarnings: [] });
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.getByLabelText('transcript')).toHaveValue('bee');
    await waitFor(() => expect(cont).toBeEnabled());
    fireEvent.click(cont);
    expect(onReady).toHaveBeenCalledWith(expect.objectContaining({ candidateId: 'cand-b', transcript: 'bee' }));
  });

  /* #4874 pass-2 — switching tab unmounts the recorder; it must not later ingest. */
  describe('recorder lifecycle', () => {
    class FakeRecorder {
      static all: FakeRecorder[] = [];
      ondataavailable: ((e: { data: Blob }) => void) | null = null;
      onstop: (() => void) | null = null;
      state = 'inactive';
      constructor() { FakeRecorder.all.push(this); }
      start() { this.state = 'recording'; }
      stop() { this.state = 'inactive'; this.ondataavailable?.({ data: new Blob(['x']) }); this.onstop?.(); }
    }
    beforeEach(() => {
      FakeRecorder.all = [];
      (globalThis as any).MediaRecorder = FakeRecorder;
      Object.defineProperty(navigator, 'mediaDevices', {
        configurable: true,
        value: { getUserMedia: vi.fn().mockResolvedValue({ getTracks: () => [{ stop: vi.fn() }] }) },
      });
    });

    it('ignores a stale recorder stopped after the user switched to Upload', async () => {
      render(wrap(<CloneCapturePanel onReady={vi.fn()} />));
      fireEvent.click(screen.getByRole('tab', { name: 'Record' }));
      fireEvent.click(screen.getByRole('button', { name: 'Record' }));
      await waitFor(() => expect(screen.getByRole('button', { name: 'Stop' })).toBeInTheDocument());
      fireEvent.click(screen.getByRole('tab', { name: 'Upload' }));
      cloneVoiceSample.mockResolvedValueOnce({ candidateId: 'cand-u', transcript: 'uploaded', durationSeconds: 1, sampleRate: 24_000, qualityWarnings: [] });
      fireEvent.change(screen.getByLabelText('Upload audio'), { target: { files: [new File([new Uint8Array([1])], 'u.wav', { type: 'audio/wav' })] } });
      await waitFor(() => expect(screen.getByLabelText('transcript')).toHaveValue('uploaded'));
      FakeRecorder.all[0].stop();
      await new Promise((r) => setTimeout(r, 0));
      expect(cloneVoiceSample).toHaveBeenCalledTimes(1);
      expect(screen.getByLabelText('transcript')).toHaveValue('uploaded');
    });

    it('leaves no orphan recorder when Record is pressed twice before the mic opens', async () => {
      const grants: Array<() => void> = [];
      (navigator.mediaDevices.getUserMedia as any).mockImplementation(() => new Promise((r) => { grants.push(() => r({ getTracks: () => [{ stop: vi.fn() }] })); }));
      render(wrap(<CloneCapturePanel onReady={vi.fn()} />));
      fireEvent.click(screen.getByRole('tab', { name: 'Record' }));
      const rec = screen.getByRole('button', { name: 'Record' });
      fireEvent.click(rec);
      fireEvent.click(rec);
      grants.forEach((g) => g());
      await waitFor(() => expect(screen.getByRole('button', { name: 'Stop' })).toBeInTheDocument());
      fireEvent.click(screen.getByRole('tab', { name: 'Upload' }));
      cloneVoiceSample.mockResolvedValueOnce({ candidateId: 'cand-u', transcript: 'uploaded', durationSeconds: 1, sampleRate: 24_000, qualityWarnings: [] });
      fireEvent.change(screen.getByLabelText('Upload audio'), { target: { files: [new File([new Uint8Array([1])], 'u.wav', { type: 'audio/wav' })] } });
      await waitFor(() => expect(screen.getByLabelText('transcript')).toHaveValue('uploaded'));
      FakeRecorder.all.forEach((r) => { if (r.state === 'recording') r.stop(); });
      await new Promise((r) => setTimeout(r, 0));
      expect(cloneVoiceSample).toHaveBeenCalledTimes(1);
      expect(screen.getByLabelText('transcript')).toHaveValue('uploaded');
    });

    it('disables Re-record until the ingest of the take settles', async () => {
      let finish!: (v: unknown) => void;
      cloneVoiceSample.mockReturnValueOnce(new Promise((r) => { finish = r; }));
      render(wrap(<CloneCapturePanel onReady={vi.fn()} />));
      fireEvent.click(screen.getByRole('tab', { name: 'Record' }));
      fireEvent.click(screen.getByRole('button', { name: 'Record' }));
      await waitFor(() => expect(screen.getByRole('button', { name: 'Stop' })).toBeInTheDocument());
      fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
      const again = () => screen.getByRole('button', { name: 'Re-record' });
      await waitFor(() => expect(again()).toBeDisabled());
      finish({ candidateId: 'cand-r', transcript: 'rec', durationSeconds: 1, sampleRate: 24_000, qualityWarnings: [] });
      await waitFor(() => expect(again()).toBeEnabled());
    });
  });

  it('shows no error when a stale ingest rejects after the latest one resolved', async () => {
    const resolvers: Array<(v: unknown) => void> = [];
    const rejecters: Array<(e: unknown) => void> = [];
    for (let i = 0; i < 2; i++) cloneVoiceSample.mockImplementationOnce(() => new Promise((res, rej) => { resolvers.push(res); rejecters.push(rej); }));
    render(wrap(<CloneCapturePanel onReady={vi.fn()} />));
    const input = screen.getByLabelText(/upload audio/i);
    const pick = (n: string) => fireEvent.change(input, { target: { files: [new File([new Uint8Array([1])], n, { type: 'audio/wav' })] } });
    pick('a.wav');
    await waitFor(() => expect(resolvers).toHaveLength(1));
    (input as HTMLInputElement).disabled = false;
    pick('b.wav');
    await waitFor(() => expect(resolvers).toHaveLength(2));
    fireEvent.change(screen.getByLabelText(/person/i), { target: { value: 'Mum' } });
    fireEvent.click(screen.getByLabelText(/i attest/i));
    resolvers[1]({ candidateId: 'cand-b', transcript: 'bee', durationSeconds: 1, sampleRate: 24_000, qualityWarnings: [] });
    await waitFor(() => expect(screen.getByLabelText('transcript')).toHaveValue('bee'));
    rejecters[0](new Error('stale boom'));
    await waitFor(() => expect(screen.getByRole('button', { name: /continue/i })).toBeEnabled());
    expect(screen.queryByText(/stale boom/)).not.toBeInTheDocument();
    expect(screen.getByLabelText('transcript')).toHaveValue('bee');
  });

  it('keeps Continue disabled while any ingest is outstanding', async () => {
    const resolvers: Array<(v: unknown) => void> = [];
    for (let i = 0; i < 2; i++) cloneVoiceSample.mockImplementationOnce(() => new Promise((r) => { resolvers.push(r); }));
    render(wrap(<CloneCapturePanel onReady={vi.fn()} />));
    const input = screen.getByLabelText(/upload audio/i);
    const pick = (n: string) => fireEvent.change(input, { target: { files: [new File([new Uint8Array([1])], n, { type: 'audio/wav' })] } });
    pick('a.wav');
    await waitFor(() => expect(resolvers).toHaveLength(1));
    (input as HTMLInputElement).disabled = false;
    pick('b.wav');
    await waitFor(() => expect(resolvers).toHaveLength(2));
    fireEvent.change(screen.getByLabelText(/person/i), { target: { value: 'Mum' } });
    fireEvent.click(screen.getByLabelText(/i attest/i));
    const cont = screen.getByRole('button', { name: /continue/i });
    // B (the latest) resolves first; A is still outstanding.
    resolvers[1]({ candidateId: 'cand-b', transcript: 'bee', durationSeconds: 1, sampleRate: 24_000, qualityWarnings: [] });
    await waitFor(() => expect(screen.getByLabelText('transcript')).toHaveValue('bee'));
    expect(cont).toBeDisabled();
    resolvers[0]({ candidateId: 'cand-a', transcript: 'ay', durationSeconds: 1, sampleRate: 24_000, qualityWarnings: [] });
    await waitFor(() => expect(cont).toBeEnabled());
  });

  /* #1836 — the transcript box is editable, so the edit has to leave the
     panel; otherwise a correction is silently discarded and the clone is
     still distilled against the raw Whisper text. */
  it('forwards the edited transcript, not the raw Whisper text', async () => {
    const onReady = vi.fn();
    render(wrap(<CloneCapturePanel onReady={onReady} />));

    const file = new File([new Uint8Array([1, 2, 3])], 's.wav', { type: 'audio/wav' });
    fireEvent.change(screen.getByLabelText(/upload/i), { target: { files: [file] } });
    await waitFor(() => expect(screen.getByLabelText('transcript')).toHaveValue('hi there'));

    fireEvent.change(screen.getByLabelText('transcript'), { target: { value: 'hi, Thea' } });
    fireEvent.change(screen.getByLabelText(/person/i), { target: { value: 'Mum' } });
    fireEvent.click(screen.getByLabelText(/i attest/i));

    const cont = screen.getByRole('button', { name: /continue/i });
    await waitFor(() => expect(cont).toBeEnabled());
    fireEvent.click(cont);

    expect(onReady).toHaveBeenCalledWith(expect.objectContaining({ transcript: 'hi, Thea' }));
  });

  /* #1836 — the textarea deliberately carries NO maxLength: the browser would
     silently drop the tail of a long paste, persisting half a correction. The
     cap is enforced by blocking Continue instead, while the field is still
     editable. Pin both halves, or someone re-adds maxLength as an "obvious"
     tidy-up and restores the truncation. */
  it('does not cap the textarea with maxLength', async () => {
    render(wrap(<CloneCapturePanel onReady={vi.fn()} />));
    const file = new File([new Uint8Array([1, 2, 3])], 's.wav', { type: 'audio/wav' });
    fireEvent.change(screen.getByLabelText(/upload/i), { target: { files: [file] } });
    await waitFor(() => expect(screen.getByLabelText('transcript')).toBeInTheDocument());
    expect(screen.getByLabelText('transcript')).not.toHaveAttribute('maxlength');
  });

  it('blocks Continue with a visible reason when the transcript exceeds the cap', async () => {
    const onReady = vi.fn();
    render(wrap(<CloneCapturePanel onReady={onReady} />));

    const file = new File([new Uint8Array([1, 2, 3])], 's.wav', { type: 'audio/wav' });
    fireEvent.change(screen.getByLabelText(/upload/i), { target: { files: [file] } });
    await waitFor(() => expect(screen.getByLabelText('transcript')).toBeInTheDocument());

    fireEvent.change(screen.getByLabelText(/person/i), { target: { value: 'Mum' } });
    fireEvent.click(screen.getByLabelText(/i attest/i));
    const cont = () => screen.getByRole('button', { name: /continue/i });
    await waitFor(() => expect(cont()).toBeEnabled());

    /* Derived from the constant, not from a literal: a literal would keep
       passing if the panel's cap drifted away from the contract's. */
    const atCap = 'x'.repeat(MAX_CLONE_TRANSCRIPT_CHARS);
    const overCap = 'x'.repeat(MAX_CLONE_TRANSCRIPT_CHARS + 1);

    // Over the cap → blocked, with the reason on screen rather than a silent cut.
    fireEvent.change(screen.getByLabelText('transcript'), { target: { value: overCap } });
    await waitFor(() => expect(cont()).toBeDisabled());
    expect(screen.getByText(/too long/i)).toBeInTheDocument();
    fireEvent.click(cont());
    expect(onReady).not.toHaveBeenCalled();

    // Trimming to the cap unblocks it, with the full text preserved.
    fireEvent.change(screen.getByLabelText('transcript'), { target: { value: atCap } });
    await waitFor(() => expect(cont()).toBeEnabled());
    fireEvent.click(cont());
    expect(onReady).toHaveBeenCalledWith(expect.objectContaining({ transcript: atCap }));
  });

  /* #1808 — the checkbox's accessible name is the short "I attest"
     aria-label; the full attestation sentence lives in a sibling <span> that
     must be programmatically associated via aria-describedby, not left as a
     visual-only neighbor a screen reader skips. */
  it('associates the attest checkbox with the full attestation sentence via aria-describedby', () => {
    render(wrap(<CloneCapturePanel onReady={vi.fn()} />));
    const checkbox = screen.getByLabelText(/i attest/i);
    const describedById = checkbox.getAttribute('aria-describedby');
    expect(describedById).toBeTruthy();
    const sentence = document.getElementById(describedById!);
    expect(sentence?.textContent).toBe(
      'I attest this is my own voice and I consent to cloning it.',
    );
  });

  /* #4874 — self and family-with-permission each have their own sentence, so
     switching away and back must swap the wording both ways. */
  it('swaps the sentence when the relationship changes from self to family and back', () => {
    render(wrap(<CloneCapturePanel onReady={vi.fn()} />));
    const checkbox = screen.getByLabelText(/i attest/i);
    const sentence = () =>
      document.getElementById(checkbox.getAttribute('aria-describedby')!)?.textContent;
    const choose = (value: string) =>
      fireEvent.change(screen.getByLabelText(/relationship/i), { target: { value } });
    const own = 'I attest this is my own voice and I consent to cloning it.';

    choose('self');
    expect(sentence()).toBe(own);
    choose('family-with-permission');
    expect(sentence()).toBe('I attest I have this person’s permission to clone their voice.');
    choose('self');
    expect(sentence()).toBe(own);
  });

  /* #1943 — the sentence is relationship-aware, so pin the arm nothing else
     covers. 'self' is pinned by the aria-describedby test above (it renders
     the default) and 'guardian-of-minor' by the wording test below; this pins
     family-with-permission — the arm where a RELATIVE rather than the subject
     is attesting. */
  it('keeps the permission wording for family-with-permission', () => {
    render(wrap(<CloneCapturePanel onReady={vi.fn()} />));
    fireEvent.change(screen.getByLabelText(/relationship/i), {
      target: { value: 'family-with-permission' },
    });
    const checkbox = screen.getByLabelText(/i attest/i);
    const sentence = document.getElementById(checkbox.getAttribute('aria-describedby')!);
    expect(sentence).toHaveTextContent(
      'I attest I have this person’s permission to clone their voice.',
    );
  });

  /* #1943 — the real attester (e.g. a guardian) is not necessarily the
     person whose voice this is. The field only appears for the two
     relationships where that can differ; asking someone to type their own
     name twice for 'self' is noise. */
  it('shows the attester field only for non-self relationships, and omits it for self', async () => {
    render(wrap(<CloneCapturePanel onReady={vi.fn()} />));
    expect(screen.queryByLabelText(/attester name/i)).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText(/relationship/i), {
      target: { value: 'family-with-permission' },
    });
    expect(screen.getByLabelText(/attester name/i)).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText(/relationship/i), { target: { value: 'guardian-of-minor' } });
    expect(screen.getByLabelText(/attester name/i)).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText(/relationship/i), { target: { value: 'self' } });
    expect(screen.queryByLabelText(/attester name/i)).not.toBeInTheDocument();
  });

  it('requires the attester name before Continue for guardian-of-minor, and forwards it', async () => {
    const onReady = vi.fn();
    render(wrap(<CloneCapturePanel onReady={onReady} />));
    const cont = () => screen.getByRole('button', { name: /continue/i });

    const file = new File([new Uint8Array([1, 2, 3])], 's.wav', { type: 'audio/wav' });
    fireEvent.change(screen.getByLabelText(/upload/i), { target: { files: [file] } });
    await waitFor(() => expect(screen.getByLabelText('transcript')).toBeInTheDocument());

    fireEvent.change(screen.getByLabelText(/person/i), { target: { value: 'Ana' } });
    fireEvent.change(screen.getByLabelText(/relationship/i), { target: { value: 'guardian-of-minor' } });
    fireEvent.click(screen.getByLabelText(/i attest/i));

    // Still gated — attester name not filled in yet.
    expect(cont()).toBeDisabled();

    fireEvent.change(screen.getByLabelText(/attester name/i), { target: { value: 'Dana' } });
    await waitFor(() => expect(cont()).toBeEnabled());

    fireEvent.click(cont());
    expect(onReady).toHaveBeenCalledWith(
      expect.objectContaining({
        consent: expect.objectContaining({
          personName: 'Ana',
          relationship: 'guardian-of-minor',
          attestedBy: 'Dana',
        }),
      }),
    );
  });

  it('does not require or send an attester for self', async () => {
    const onReady = vi.fn();
    render(wrap(<CloneCapturePanel onReady={onReady} />));

    const file = new File([new Uint8Array([1, 2, 3])], 's.wav', { type: 'audio/wav' });
    fireEvent.change(screen.getByLabelText(/upload/i), { target: { files: [file] } });
    await waitFor(() => expect(screen.getByLabelText('transcript')).toBeInTheDocument());

    fireEvent.change(screen.getByLabelText(/person/i), { target: { value: 'Mum' } });
    fireEvent.click(screen.getByLabelText(/i attest/i));
    await waitFor(() => expect(screen.getByRole('button', { name: /continue/i })).toBeEnabled());

    fireEvent.click(screen.getByRole('button', { name: /continue/i }));
    expect(onReady).toHaveBeenCalledWith(
      expect.objectContaining({
        consent: { personName: 'Mum', relationship: 'self', permittedUse: 'personal' },
      }),
    );
  });

  /* #4874 — the native file input is hidden behind a styled button, so the
     button has to forward the click or the picker can never open. */
  it('opens the hidden file input from the Choose file button, and a pick still ingests', async () => {
    const click = vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(() => {});
    try {
      render(wrap(<CloneCapturePanel onReady={vi.fn()} />));
      const input = screen.getByLabelText('Upload audio');

      fireEvent.click(screen.getByRole('button', { name: 'Choose file' }));
      expect(click).toHaveBeenCalledTimes(1);
      expect(click.mock.contexts[0]).toBe(input);

      const file = new File([new Uint8Array([1, 2, 3])], 's.wav', { type: 'audio/wav' });
      fireEvent.change(input, { target: { files: [file] } });
      await waitFor(() => expect(screen.getByLabelText('transcript')).toHaveValue('hi there'));
      expect(cloneVoiceSample).toHaveBeenCalledTimes(1);
    } finally {
      click.mockRestore();
    }
  });

  /* #4874 — without the reset, picking the same file again fires no change
     event, so a failed upload could not be retried with that file. */
  it('resets the file input after a pick so the same file can be picked again', async () => {
    render(wrap(<CloneCapturePanel onReady={vi.fn()} />));
    const input = screen.getByLabelText('Upload audio');
    const setValue = vi.fn();
    Object.defineProperty(input, 'value', { configurable: true, get: () => '', set: setValue });

    const file = new File([new Uint8Array([1, 2, 3])], 's.wav', { type: 'audio/wav' });
    fireEvent.change(input, { target: { files: [file] } });

    expect(setValue).toHaveBeenCalledWith('');
    await waitFor(() => expect(screen.getByLabelText('transcript')).toBeInTheDocument());
  });

  it('disables Choose file while the sample is processing', async () => {
    let finish!: (v: unknown) => void;
    cloneVoiceSample.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    render(wrap(<CloneCapturePanel onReady={vi.fn()} />));
    const choose = () => screen.getByRole('button', { name: 'Choose file' });
    expect(choose()).toBeEnabled();

    const file = new File([new Uint8Array([1, 2, 3])], 's.wav', { type: 'audio/wav' });
    fireEvent.change(screen.getByLabelText('Upload audio'), { target: { files: [file] } });
    await waitFor(() => expect(choose()).toBeDisabled());

    finish({ candidateId: 'cand-1', transcript: 'hi there', durationSeconds: 9, sampleRate: 24_000, qualityWarnings: [] });
    await waitFor(() => expect(choose()).toBeEnabled());
  });

  it('switches the selected tab and the capture panel between Record and Upload', () => {
    render(wrap(<CloneCapturePanel onReady={vi.fn()} />));
    expect(screen.getByRole('tablist', { name: 'Sample source' })).toBeInTheDocument();
    const record = () => screen.getByRole('tab', { name: 'Record' });
    const upload = () => screen.getByRole('tab', { name: 'Upload' });

    expect(upload()).toHaveAttribute('aria-selected', 'true');
    expect(record()).toHaveAttribute('aria-selected', 'false');
    expect(screen.getByRole('button', { name: 'Choose file' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Record' })).not.toBeInTheDocument();

    fireEvent.click(record());
    expect(record()).toHaveAttribute('aria-selected', 'true');
    expect(upload()).toHaveAttribute('aria-selected', 'false');
    expect(screen.getByRole('button', { name: 'Record' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Choose file' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Upload audio')).not.toBeInTheDocument();

    fireEvent.click(upload());
    expect(upload()).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('button', { name: 'Choose file' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Record' })).not.toBeInTheDocument();
  });

  /* #4874 — each field has a visible label tied to the same control that the
     existing accessible name finds. */
  it('associates every visible field label with its control', async () => {
    render(wrap(<CloneCapturePanel onReady={vi.fn()} />));
    fireEvent.change(screen.getByLabelText('relationship'), { target: { value: 'guardian-of-minor' } });
    const file = new File([new Uint8Array([1, 2, 3])], 's.wav', { type: 'audio/wav' });
    fireEvent.change(screen.getByLabelText('Upload audio'), { target: { files: [file] } });
    await waitFor(() => expect(screen.getByLabelText('transcript')).toBeInTheDocument());

    for (const [visible, accessible] of [
      ['Upload a clip', 'Upload audio'],
      ['Transcript', 'transcript'],
      ['Person’s name', 'person name'],
      ['Relationship', 'relationship'],
      ['Your name (the attester)', 'attester name'],
    ]) {
      const label = screen.getByText(visible, { selector: 'label' }) as HTMLLabelElement;
      expect(label.control).toBe(screen.getByLabelText(accessible));
    }
  });

  it('shows the guardian-specific attestation sentence for guardian-of-minor', () => {
    render(wrap(<CloneCapturePanel onReady={vi.fn()} />));
    fireEvent.change(screen.getByLabelText(/relationship/i), { target: { value: 'guardian-of-minor' } });
    const checkbox = screen.getByLabelText(/i attest/i);
    const describedById = checkbox.getAttribute('aria-describedby');
    expect(describedById).toBeTruthy();
    const sentence = document.getElementById(describedById!);
    expect(sentence).toHaveTextContent(
      'I attest, as this child’s guardian, that I consent to cloning their voice.',
    );
  });
});
