/**
 * Lines of a print job laid out on a fixed number of character columns: what a receipt roll
 * prints with its built-in font, and what a saved text file holds.
 */
import type { PrintedLine } from './protocol';

/** One printed row, already padded to its place across the paper. */
export interface Row {
  text: string;
  bold: boolean;
  /** Twice as wide and tall: the row was laid out on half the columns. */
  large: boolean;
}

/** What a receipt printer's built-in font cannot print, written the nearest way it can. */
const REPLACEMENTS: Record<string, string> = {
  '₹': 'Rs.',
  '€': 'EUR ',
  '£': 'GBP ',
  '¥': 'JPY ',
  '–': '-',
  '—': '-',
  '‘': "'",
  '’': "'",
  '“': '"',
  '”': '"',
  '·': '-',
  '•': '-',
  '…': '...',
  '×': 'x',
  ' ': ' ',
  ' ': ' ',
  '\t': ' ',
};

/** Plain ASCII: accents dropped (é → e), symbols spelled out (₹ → Rs.), anything else a `?`. */
export function toAscii(text: string): string {
  return text.replace(/[^\x20-\x7e\n]/g, (char) => REPLACEMENTS[char] ?? (char.normalize('NFKD').replace(/[^\x20-\x7e]/g, '') || '?'));
}

/** Words on lines no wider than `width`; a word longer than a line is cut. Each `\n` starts a new line. */
export function wrap(text: string, width: number): string[] {
  const out: string[] = [];
  for (const paragraph of text.split('\n')) {
    let line = '';
    for (const word of paragraph.split(/\s+/).filter(Boolean)) {
      let rest = word;
      while (rest.length > width) {
        if (line) out.push(line);
        line = '';
        out.push(rest.slice(0, width));
        rest = rest.slice(width);
      }
      if (!rest) continue;
      if (!line) line = rest;
      else if (line.length + 1 + rest.length <= width) line += ` ${rest}`;
      else {
        out.push(line);
        line = rest;
      }
    }
    out.push(line);
  }
  return out;
}

/**
 * A label and a value on one line, the value against the right edge. A long label wraps beside the
 * value; a value too long to sit beside its label goes on the lines under it.
 */
export function pairRows(left: string, right: string, width: number): string[] {
  if (!right) return wrap(left, width);
  if (left.length + 1 + right.length <= width) return [left + right.padStart(width - left.length)];
  if (right.length + 1 <= Math.floor(width * 0.6)) {
    const [first = '', ...rest] = wrap(left, width - right.length - 1);
    return [first + right.padStart(width - first.length), ...rest];
  }
  return [...wrap(left, width), ...wrap(right, width).map((line) => line.padStart(width))];
}

function aligned(text: string, width: number, align: 'left' | 'center' | 'right'): string {
  if (align === 'right') return text.padStart(width);
  if (align === 'center') return ' '.repeat(Math.max(0, Math.floor((width - text.length) / 2))) + text;
  return text;
}

/**
 * The rows a job prints as, on paper `columns` characters wide. On a receipt `roll` the text is
 * kept to what the printer's font has, and large lines print at double width, so they are laid
 * out on half the columns. Otherwise (a text file) the text is kept as it is, at one size.
 */
export function layout(lines: readonly PrintedLine[], columns: number, roll: boolean): Row[] {
  const rows: Row[] = [];
  const printable = roll ? toAscii : (text: string) => text;
  for (const line of lines) {
    if (line.kind === 'rule') rows.push({ text: '-'.repeat(columns), bold: false, large: false });
    else if (line.kind === 'gap') rows.push({ text: '', bold: false, large: false });
    else {
      const large = roll && line.large;
      const width = large ? Math.floor(columns / 2) : columns;
      const texts = line.kind === 'text' ? wrap(printable(line.text), width).map((text) => aligned(text, width, line.align)) : pairRows(printable(line.left), printable(line.right), width);
      for (const text of texts) rows.push({ text, bold: line.bold, large });
    }
  }
  return rows;
}

/** A job as plain text, the way it is saved to a folder. */
export function toText(lines: readonly PrintedLine[], columns: number): string {
  return `${layout(lines, columns, false)
    .map((row) => row.text.trimEnd())
    .join('\n')}\n`;
}
