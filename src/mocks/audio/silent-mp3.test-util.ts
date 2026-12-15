/* Test helper: walk a buildSilentMp3 file frame by frame from its own headers
   (MPEG-2 L3, 8 kbps, 22.05 kHz => 26 bytes, 576 samples) and return the
   decoded length in seconds. Throws on any byte that isn't a frame header. */
export function decodeSilentMp3Sec(bytes: Uint8Array): number {
  let frames = 0;
  for (let pos = 0; pos < bytes.length; pos += 26, frames++) {
    if (
      bytes[pos] !== 0xff ||
      bytes[pos + 1] !== 0xf3 ||
      bytes[pos + 2] !== 0x10 ||
      bytes[pos + 3] !== 0xc0
    ) {
      throw new Error(`bad frame header at byte ${pos}`);
    }
  }
  if (bytes.length % 26 !== 0) throw new Error('truncated final frame');
  return (frames * 576) / 22050;
}
