/**
 * A job laid out as lines, written as a PDF: how a receipt prints through CUPS on a printer that
 * does not take ESC/POS commands. It follows what Windows does with such a job: on a receipt roll
 * (under 4 inches wide) it prints edge to edge, as long as it needs to be; on a page it keeps to a
 * column at the top, onto more pages when it is long.
 *
 * Courier, which every PDF reader and printer has, so nothing needs to be carried in the file.
 */
import { layout, type Row } from './layout';
import type { PrintedLine } from './protocol';
import type { Paper } from './documents';

const POINTS_PER_MM = 72 / 25.4;
/** Courier's letters are each 0.6 of its size across. */
const COURIER_WIDTH = 0.6;
/** A receipt roll is narrower than this. */
const ROLL_WIDTH_MM = 101.6;
/** The longest page a PDF may have. */
const LONGEST_PAGE = 14_400;

export interface ReceiptPage {
  /** Points. */
  width: number;
  height: number;
  rows: { row: Row; size: number; x: number; y: number }[];
}

/** Where each row goes, on the paper the printer is set up with (a roll 80 mm wide when it is not known). */
export function receiptPages(lines: readonly PrintedLine[], paper: Paper | null): ReceiptPage[] {
  const width = (paper?.width ?? 80) * POINTS_PER_MM;
  const roll = width < ROLL_WIDTH_MM * POINTS_PER_MM;
  const columns = roll && width < 70 * POINTS_PER_MM ? 32 : 48;
  const margin = roll ? 2 * POINTS_PER_MM : 10 * POINTS_PER_MM;
  const textWidth = roll ? width - 2 * margin : Math.min(width - 2 * margin, 122 * POINTS_PER_MM);
  const size = Math.round((textWidth / (columns * COURIER_WIDTH)) * 100) / 100;
  const rows = layout(lines, columns, true);
  const heightOf = (row: Row) => size * 1.25 * (row.large ? 2 : 1);

  if (roll) {
    // One page as long as the receipt, unless it is longer than a PDF page may be.
    const pages: ReceiptPage[] = [];
    let start = 0;
    while (start < rows.length || pages.length === 0) {
      let used = 2 * margin;
      let end = start;
      while (end < rows.length && used + heightOf(rows[end]!) <= LONGEST_PAGE) used += heightOf(rows[end++]!);
      pages.push(placed(rows.slice(start, end), width, Math.max(used, 20 * POINTS_PER_MM), margin, size, heightOf));
      start = end;
      if (end === rows.length) break;
    }
    return pages;
  }

  const height = (paper?.height ?? 297) * POINTS_PER_MM;
  const pages: ReceiptPage[] = [];
  let start = 0;
  do {
    let used = 2 * margin;
    let end = start;
    while (end < rows.length && used + heightOf(rows[end]!) <= height) used += heightOf(rows[end++]!);
    if (end === start && start < rows.length) end++; // a row taller than the page still prints
    pages.push(placed(rows.slice(start, end), width, height, margin, size, heightOf));
    start = end;
  } while (start < rows.length);
  return pages;
}

function placed(rows: Row[], width: number, height: number, margin: number, size: number, heightOf: (row: Row) => number): ReceiptPage {
  let y = height - margin;
  return {
    width,
    height,
    rows: rows.map((row) => {
      y -= heightOf(row);
      // The text sits on its baseline, a fifth of the line above the bottom of its row.
      return { row, size: row.large ? size * 2 : size, x: margin, y: y + heightOf(row) * 0.2 };
    }),
  };
}

const number = (value: number) => String(Math.round(value * 100) / 100);
const pdfText = (text: string) => text.replace(/[\\()]/g, (char) => `\\${char}`);

/** The PDF of a job laid out as lines. */
export function receiptPdf(lines: readonly PrintedLine[], paper: Paper | null, title = 'Receipt'): Uint8Array {
  const pages = receiptPages(lines, paper);
  const objects: string[] = [];
  const add = (body: string) => objects.push(body); // an object's number is its place, from 1
  const catalog = add('');
  const pagesObject = add('');
  const regular = add('<< /Type /Font /Subtype /Type1 /BaseFont /Courier /Encoding /WinAnsiEncoding >>');
  const bold = add('<< /Type /Font /Subtype /Type1 /BaseFont /Courier-Bold /Encoding /WinAnsiEncoding >>');
  const kids: number[] = [];
  for (const page of pages) {
    const text = page.rows
      .filter(({ row }) => row.text.trim())
      .map(({ row, size, x, y }) => `BT /${row.bold ? 'F2' : 'F1'} ${number(size)} Tf ${number(x)} ${number(y)} Td (${pdfText(row.text)}) Tj ET`)
      .join('\n');
    const content = add(`<< /Length ${text.length} >>\nstream\n${text}\nendstream`);
    kids.push(add(`<< /Type /Page /Parent ${pagesObject} 0 R /MediaBox [0 0 ${number(page.width)} ${number(page.height)}] /Resources << /Font << /F1 ${regular} 0 R /F2 ${bold} 0 R >> >> /Contents ${content} 0 R >>`));
  }
  const info = add(`<< /Title (${pdfText(title.replace(/[^\x20-\x7e]/g, '?'))}) /Producer (Koshi webPrint) >>`);
  objects[catalog - 1] = `<< /Type /Catalog /Pages ${pagesObject} 0 R >>`;
  objects[pagesObject - 1] = `<< /Type /Pages /Kids [${kids.map((kid) => `${kid} 0 R`).join(' ')}] /Count ${kids.length} >>`;

  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((body, index) => {
    offsets.push(out.length);
    out += `${index + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root ${catalog} 0 R /Info ${info} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new Uint8Array(Buffer.from(out, 'latin1'));
}
