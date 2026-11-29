import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { VoiceRecorder } from './voice-recorder';

class FakeRecorder {
  ondataavailable: ((e: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  state = 'inactive';
  start() { this.state = 'recording'; }
  stop() { this.state = 'inactive'; this.ondataavailable?.({ data: new Blob(['x'], { type: 'audio/webm' }) }); this.onstop?.(); }
}

beforeEach(() => {
  (globalThis as any).MediaRecorder = FakeRecorder;
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: { getUserMedia: vi.fn().mockResolvedValue({ getTracks: () => [{ stop: vi.fn() }] }) },
  });
});

it('records then emits a blob on stop', async () => {
  const onRecorded = vi.fn();
  render(<VoiceRecorder onRecorded={onRecorded} />);
  fireEvent.click(screen.getByRole('button', { name: /record/i }));
  await waitFor(() => expect(screen.getByRole('button', { name: /stop/i })).toBeInTheDocument());
  fireEvent.click(screen.getByRole('button', { name: /stop/i }));
  await waitFor(() => expect(onRecorded).toHaveBeenCalledWith(expect.any(Blob)));
});

it('shows a permission-denied fallback', async () => {
  (navigator.mediaDevices.getUserMedia as any).mockRejectedValueOnce(new Error('denied'));
  render(<VoiceRecorder onRecorded={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: /record/i }));
  await waitFor(() => expect(screen.getByText(/mic/i)).toBeInTheDocument());
});

/* #4874 pass-2 — a recorder that is no longer on screen holds no mic and emits nothing. */
describe('VoiceRecorder unmount', () => {
  function mockStream() {
    const track = { stop: vi.fn() };
    const getUserMedia = vi.fn().mockResolvedValue({ getTracks: () => [track] });
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } });
    return { track, getUserMedia };
  }

  it('stops the mic and emits nothing when unmounted mid-recording', async () => {
    const { track } = mockStream();
    const onRecorded = vi.fn();
    const { unmount } = render(<VoiceRecorder onRecorded={onRecorded} />);
    fireEvent.click(screen.getByRole('button', { name: /record/i }));
    await waitFor(() => expect(screen.getByRole('button', { name: /stop/i })).toBeInTheDocument());
    unmount();
    expect(track.stop).toHaveBeenCalled();
    expect(onRecorded).not.toHaveBeenCalled();
  });

  it('leaves nothing recording when unmounted before the permission prompt is answered', async () => {
    const { track, getUserMedia } = mockStream();
    let grant: (s: unknown) => void = () => {};
    getUserMedia.mockImplementationOnce(() => new Promise((r) => { grant = r; }));
    const started: FakeRecorder[] = [];
    (globalThis as any).MediaRecorder = class extends FakeRecorder { constructor() { super(); started.push(this); } };
    const onRecorded = vi.fn();
    const { unmount } = render(<VoiceRecorder onRecorded={onRecorded} />);
    fireEvent.click(screen.getByRole('button', { name: /record/i }));
    unmount();
    grant({ getTracks: () => [track] });
    await new Promise((r) => setTimeout(r, 0));
    expect(track.stop).toHaveBeenCalled();
    expect(started.every((r) => r.state !== 'recording')).toBe(true);
    expect(onRecorded).not.toHaveBeenCalled();
  });
});

/* #4874 pass-3 — a second Record press while the mic is opening must not orphan a recorder. */
describe('VoiceRecorder double start', () => {
  it('ignores a second Record press while getUserMedia is pending', async () => {
    const tracks = [{ stop: vi.fn() }, { stop: vi.fn() }];
    const grants: Array<(s: unknown) => void> = [];
    let n = 0;
    const getUserMedia = vi.fn().mockImplementation(() => new Promise((r) => { const i = n++; grants.push(() => r({ getTracks: () => [tracks[i]] })); }));
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } });
    const started: FakeRecorder[] = [];
    (globalThis as any).MediaRecorder = class extends FakeRecorder { constructor() { super(); started.push(this); } };
    render(<VoiceRecorder onRecorded={vi.fn()} />);
    const rec = screen.getByRole('button', { name: /record/i });
    fireEvent.click(rec);
    fireEvent.click(rec);
    grants.forEach((g) => g(undefined));
    await waitFor(() => expect(screen.getByRole('button', { name: /stop/i })).toBeInTheDocument());
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: /stop/i }));
    await waitFor(() => expect(screen.getByRole('button', { name: /re-record/i })).toBeInTheDocument());
    expect(started.every((r) => r.state !== 'recording')).toBe(true);
    expect(tracks[0].stop).toHaveBeenCalled();
  });
});
