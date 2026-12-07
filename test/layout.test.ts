import { describe, expect, test } from 'bun:test';
import { printJob, type PrintLine } from '../src/protocol';
import { escpos } from '../src/escpos';
import { layout, pairRows, toAscii, toText, wrap } from '../src/layout';

const lines = (list: PrintLine[]) => printJob.parse({ title: 't', lines: list }).lines;

describe('text on a receipt roll', () => {
  test('symbols a receipt font lacks are spelled out, accents dropped', () => {
    expect(toAscii('₹1,250.00')).toBe('Rs.1,250.00');
    expect(toAscii('Zoë’s fees – April')).toBe("Zoe's fees - April");
    expect(toAscii('1 000,00 €')).toBe('1 000,00 EUR ');
    expect(toAscii('日本')).toBe('??');
  });

  test('words wrap to the width, and a word longer than a line is cut', () => {
    expect(wrap('Tuition fee for the first term', 12)).toEqual(['Tuition fee', 'for the', 'first term']);
    expect(wrap('ABCDEFGHIJKLMNOP', 6)).toEqual(['ABCDEF', 'GHIJKL', 'MNOP']);
    expect(wrap('one\ntwo', 20)).toEqual(['one', 'two']);
    expect(wrap('', 10)).toEqual(['']);
  });

  test('a label and a value share a line, the value against the right edge', () => {
    expect(pairRows('Total', '100.00', 20)).toEqual(['Total         100.00']);
  });

  test('a long label wraps beside its value', () => {
    expect(pairRows('Tuition fee for April and May', 'Rs.12,000.00', 32)).toEqual(['Tuition fee for     Rs.12,000.00', 'April and May']);
  });

  test('a value too long to sit beside its label goes under it, on the right', () => {
    const rows = pairRows('Received from', 'Venkataraman Krishnamurthy Subramanian', 32);
    expect(rows[0]).toBe('Received from');
    expect(rows.slice(1).every((row) => row.length === 32)).toBe(true);
  });

  test('large lines take half the columns on a receipt printer, and are normal in a text file', () => {
    const job = lines([{ kind: 'text', text: 'Greenwood High', align: 'center', large: true, bold: true }, { kind: 'rule' }, { kind: 'gap' }]);
    expect(layout(job, 32, true)).toEqual([
      { text: ' Greenwood High', bold: true, large: true },
      { text: '-'.repeat(32), bold: false, large: false },
      { text: '', bold: false, large: false },
    ]);
    expect(toText(job, 32)).toBe(`         Greenwood High\n${'-'.repeat(32)}\n\n`);
  });

  test('a whole receipt fits the paper at 32 and 48 columns', () => {
    // A receipt as a web app lays it out: a letterhead, labels with values, a large amount.
    const job = printJob.parse({
      title: 'Receipt RCT-2026-00042',
      lines: [
        { kind: 'text', text: 'Greenwood International School', align: 'center', bold: true, large: true },
        { kind: 'text', text: '12 Park Road, Bengaluru', align: 'center' },
        { kind: 'text', text: '080 1234 5678', align: 'center' },
        { kind: 'rule' },
        { kind: 'text', text: 'RECEIPT', align: 'center', bold: true },
        { kind: 'pair', left: 'Receipt no.', right: 'RCT-2026-00042', bold: true },
        { kind: 'pair', left: 'Date', right: '2026-12-07' },
        { kind: 'pair', left: 'Received from', right: 'Aarav Sharma' },
        { kind: 'pair', left: 'Invoice', right: 'INV-2026-00110 · Term 2' },
        { kind: 'rule' },
        { kind: 'pair', left: 'Tuition fee', right: '₹12,500.00' },
        { kind: 'rule' },
        { kind: 'pair', left: 'Amount received', right: '₹12,500.00', bold: true, large: true },
        { kind: 'pair', left: 'Balance', right: '₹0.00', bold: true },
        { kind: 'gap' },
        { kind: 'text', text: 'Recorded 2026-12-07 by Priya Nair.' },
        { kind: 'text', text: 'This is a computer-generated receipt.', align: 'center' },
      ],
    });
    for (const columns of [32, 48]) {
      const rows = layout(job.lines, columns, true);
      for (const row of rows) expect(row.text.length).toBeLessThanOrEqual(row.large ? columns / 2 : columns);
      const text = rows.map((row) => row.text).join('\n');
      expect(text).toContain('RCT-2026-00042');
      expect(text).toContain('Rs.12,500.00');
      expect(text).not.toMatch(/[^\x20-\x7e\n]/);
    }
  });
});

describe('ESC/POS', () => {
  test('starts afresh, sets bold and size per row, and cuts at the end', () => {
    const bytes = Array.from(escpos([{ text: 'Hi', bold: true, large: true }], { cut: true }));
    expect(bytes.slice(0, 2)).toEqual([0x1b, 0x40]);
    expect(bytes.slice(2, 8)).toEqual([0x1b, 0x45, 1, 0x1d, 0x21, 0x11]);
    expect(bytes.slice(8, 11)).toEqual([0x48, 0x69, 0x0a]);
    expect(bytes.slice(-4)).toEqual([0x1d, 0x56, 0x42, 3]);
  });

  test('without a cutter the paper is only fed out', () => {
    expect(Array.from(escpos([], { cut: false })).slice(-3)).toEqual([0x1b, 0x64, 5]);
  });
});
