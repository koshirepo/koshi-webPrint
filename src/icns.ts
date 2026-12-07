/**
 * A macOS icon (.icns) made of PNG images, as macOS has read them since 10.7: a short header, then
 * each PNG under the code for its size. No image library needed.
 */

/** The codes for PNG images by their size in pixels. */
const CODES: Record<number, string> = { 32: 'ic11', 64: 'ic12', 128: 'ic07', 256: 'ic08', 512: 'ic09', 1024: 'ic10' };

export function icnsFromPngs(pngs: readonly { size: number; png: Uint8Array }[]): Uint8Array {
  const total = 8 + pngs.reduce((sum, { png }) => sum + 8 + png.length, 0);
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  out.set(Buffer.from('icns', 'latin1'), 0);
  view.setUint32(4, total);
  let at = 8;
  for (const { size, png } of pngs) {
    const code = CODES[size];
    if (!code) throw new Error(`An icns has no place for a ${size}-pixel image`);
    out.set(Buffer.from(code, 'latin1'), at);
    view.setUint32(at + 4, 8 + png.length);
    out.set(png, at + 8);
    at += 8 + png.length;
  }
  return out;
}
