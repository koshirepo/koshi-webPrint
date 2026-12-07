import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { printJob } from '../src/protocol';
import { PrintError, printerFor, receiptBytes, sendRaw } from '../src/printers';

const folder = mkdtempSync(join(tmpdir(), 'print-companion-printers-'));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

const job = printJob.parse({ title: 'Receipt RCT/1', copies: 2, lines: [{ kind: 'pair', left: 'Amount', right: '₹500.00', bold: true }] });

/** A stand-in for a receipt printer's raw port: keeps what it is sent. */
function fakePrinter(): Promise<{ port: number; received: Promise<Buffer>; close: () => void }> {
  return new Promise((resolve) => {
    let deliver: (bytes: Buffer) => void;
    const received = new Promise<Buffer>((done) => (deliver = done));
    const server = createServer((socket) => {
      const chunks: Buffer[] = [];
      socket.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      socket.on('end', () => deliver(Buffer.concat(chunks)));
    });
    server.listen(0, '127.0.0.1', () => resolve({ port: (server.address() as AddressInfo).port, received, close: () => server.close() }));
  });
}

describe('a receipt printer on the network', () => {
  test('gets every copy, each cut off', async () => {
    const bytes = receiptBytes(job, 32, true);
    const one = bytes.length / 2;
    expect(Array.from(bytes.slice(one - 4, one))).toEqual([0x1d, 0x56, 0x42, 3]);
    expect(Buffer.from(bytes).toString('latin1')).toContain(`Amount${' '.repeat(17)}Rs.500.00`);
  });

  test('is sent the bytes over its raw port', async () => {
    const printer = await fakePrinter();
    try {
      await printerFor({ kind: 'network', host: '127.0.0.1', port: printer.port, columns: 32, cut: true }).print(job);
      expect(Array.from(await printer.received)).toEqual(Array.from(receiptBytes(job, 32, true)));
    } finally {
      printer.close();
    }
  });

  test('that cannot be reached is a print error saying so', async () => {
    const printer = await fakePrinter();
    printer.close();
    await Bun.sleep(20);
    const sent = sendRaw('127.0.0.1', printer.port, new Uint8Array([1]), 2000);
    await expect(sent).rejects.toBeInstanceOf(PrintError);
    await expect(sent).rejects.toThrow(/could not be reached/);
  });
});

describe('a folder', () => {
  test('gets each job as a text file, written as it is', async () => {
    const path = join(folder, 'receipts');
    const printer = printerFor({ kind: 'folder', path, columns: 32 });
    expect(printer).toMatchObject({ kind: 'folder', name: path });
    await printer.print(job);
    const [file] = readdirSync(path);
    expect(file).toMatch(/-Receipt-RCT-1\.txt$/);
    expect(readFileSync(join(path, file!), 'utf8')).toBe(`Amount${' '.repeat(19)}₹500.00\n`);
  });
});

describe('a Windows printer', () => {
  test('is named, or is the default printer', () => {
    expect(printerFor({ kind: 'windows', name: 'EPSON TM-T82' })).toMatchObject({ kind: 'windows', name: 'EPSON TM-T82' });
    expect(printerFor({ kind: 'windows' })).toMatchObject({ kind: 'windows', name: 'Default printer' });
  });
});
