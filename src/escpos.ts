/**
 * ESC/POS: the commands receipt printers (Epson, TVS, Xprinter, and most others) take straight
 * over the network, without a driver. Only the handful a receipt needs.
 */
import type { Row } from './layout';

const ESC = 0x1b;
const GS = 0x1d;
const LF = 0x0a;

/** The bytes that print the rows, then feed the paper past the cutter and cut it when asked. */
export function escpos(rows: readonly Row[], options: { cut: boolean }): Uint8Array {
  const out: number[] = [ESC, 0x40]; // start afresh
  for (const row of rows) {
    out.push(ESC, 0x45, row.bold ? 1 : 0); // bold on or off
    out.push(GS, 0x21, row.large ? 0x11 : 0x00); // double width and height, or normal
    // Rows are laid out in ASCII already; anything else would print as the code page's own character.
    for (const char of row.text) out.push(char.charCodeAt(0) & 0x7f);
    out.push(LF);
  }
  out.push(ESC, 0x45, 0, GS, 0x21, 0);
  // Feed to the cutter (and a little more) and cut, leaving a corner attached; or just feed the paper out.
  out.push(...(options.cut ? [GS, 0x56, 0x42, 3] : [ESC, 0x64, 5]));
  return Uint8Array.from(out);
}
