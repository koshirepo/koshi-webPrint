/**
 * A Windows icon (.ico) made of PNG images, as Windows has read them since Vista: a short
 * directory, then each PNG as it is. No image library needed.
 */

/** The width and height a PNG says it has, from its header. */
export function pngSize(png: Uint8Array): { width: number; height: number } {
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (png.length < 24 || signature.some((byte, index) => png[index] !== byte)) throw new Error('Not a PNG image');
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

export function icoFromPngs(pngs: readonly Uint8Array[]): Uint8Array {
  const directory = 6 + 16 * pngs.length;
  const out = new Uint8Array(directory + pngs.reduce((total, png) => total + png.length, 0));
  const view = new DataView(out.buffer);
  view.setUint16(2, 1, true); // an icon
  view.setUint16(4, pngs.length, true);
  let offset = directory;
  pngs.forEach((png, index) => {
    const { width, height } = pngSize(png);
    if (width > 256 || height > 256) throw new Error('An icon image is at most 256 pixels across');
    const entry = 6 + 16 * index;
    view.setUint8(entry, width === 256 ? 0 : width); // 0 stands for 256
    view.setUint8(entry + 1, height === 256 ? 0 : height);
    view.setUint16(entry + 4, 1, true); // colour planes
    view.setUint16(entry + 6, 32, true); // bits per pixel
    view.setUint32(entry + 8, png.length, true);
    view.setUint32(entry + 12, offset, true);
    out.set(png, offset);
    offset += png.length;
  });
  return out;
}
