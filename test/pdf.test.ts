import { describe, expect, test } from 'bun:test';
import { receiptPages, receiptPdf } from '../src/pdf';
import { printJob, testPrintJob } from '../src/protocol';

const lines = printJob.parse(testPrintJob('7 Dec 2026, 10:00')).lines;
const MM = 72 / 25.4;

describe('a receipt drawn as a PDF, for a printer that takes no ESC/POS', () => {
  test('on a roll it prints edge to edge, as long as it needs to be, 48 characters across 80 mm', () => {
    const [page, ...more] = receiptPages(lines, { width: 80, height: 297 });
    expect(more).toEqual([]);
    expect(page!.width).toBeCloseTo(80 * MM, 1);
    expect(page!.height).toBeLessThan(100 * MM);
    const normal = page!.rows.find(({ row }) => !row.large)!;
    expect(normal.row.text.length).toBeLessThanOrEqual(48);
    expect(normal.size * 0.6 * 48).toBeCloseTo(76 * MM, 0);
    expect(page!.rows.find(({ row }) => row.large)!.size).toBeCloseTo(normal.size * 2, 5);
  });

  test('a 58 mm roll takes 32 characters', () => {
    const [page] = receiptPages(lines, { width: 58, height: 200 });
    expect(Math.max(...page!.rows.map(({ row }) => (row.large ? row.text.length * 2 : row.text.length)))).toBeLessThanOrEqual(32);
  });

  test('on a page it keeps to a column at the top, onto more pages when it is long', () => {
    const long = printJob.parse({ title: 'Long', lines: Array.from({ length: 200 }, (_, index) => ({ kind: 'text', text: `Line ${index}` })) }).lines;
    const pages = receiptPages(long, { width: 210, height: 297 });
    expect(pages.length).toBeGreaterThan(1);
    expect(pages.every((page) => Math.abs(page.height - 297 * MM) < 0.01)).toBe(true);
    expect(pages.flatMap((page) => page.rows).length).toBe(200);
    expect(pages[0]!.rows[0]!.x).toBeCloseTo(10 * MM, 1);
    expect(pages[0]!.rows[0]!.y).toBeGreaterThan(270 * MM);
  });

  test('the PDF is whole: every object where the cross-reference table says', () => {
    const pdf = Buffer.from(receiptPdf(lines, null, 'Test (page)')).toString('latin1');
    expect(pdf.startsWith('%PDF-1.4\n')).toBe(true);
    expect(pdf.endsWith('%%EOF\n')).toBe(true);
    const start = Number(/startxref\n(\d+)/.exec(pdf)![1]);
    expect(pdf.slice(start, start + 4)).toBe('xref');
    const offsets = [...pdf.slice(start).matchAll(/^(\d{10}) 00000 n $/gm)].map((match) => Number(match[1]));
    offsets.forEach((offset, index) => expect(pdf.slice(offset).startsWith(`${index + 1} 0 obj`)).toBe(true));
    expect(pdf).toContain('/BaseFont /Courier-Bold');
    expect(pdf).toContain(' TEST PAGE) Tj');
    expect(pdf).toContain('/Title (Test \\(page\\))');
  });

  test('a stream says its own length', () => {
    const pdf = Buffer.from(receiptPdf(lines, null)).toString('latin1');
    const match = /<< \/Length (\d+) >>\nstream\n/.exec(pdf)!;
    const begin = match.index + match[0].length;
    expect(pdf.slice(begin + Number(match[1]), begin + Number(match[1]) + 10)).toBe('\nendstream');
  });
});
