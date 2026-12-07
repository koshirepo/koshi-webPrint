import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rawDestination, rawJob } from '../src/protocol';
import { agentConfig } from '../src/config';
import { windowsCondition } from '../src/condition';
import { labelPrinterFor, printerFor } from '../src/printers';
import { drawerPulse, printRawOnWindows, rawBytes, saveRawToFolder, testLabelJob, TEST_LABEL_LANGUAGES } from '../src/raw';

const folder = mkdtempSync(join(tmpdir(), 'print-companion-raw-'));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

const ZPL = '^XA^FO40,40^A0N,40,40^FDShelf A-12^FS^XZ';
const label = (copies = 1) => rawJob.parse({ title: 'Label A-12', raw: { language: 'zpl', text: ZPL }, copies });

/** A stand-in for a printer's raw port: keeps what it is sent. */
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

describe('a job of printer commands', () => {
  test('goes to the receipt printer in ESC/POS, the label printer in a label language, and else where it says', () => {
    expect(rawDestination('escpos')).toBe('receipts');
    expect(['zpl', 'epl', 'tspl', 'cpcl', 'dpl', 'sbpl'].map((language) => rawDestination(language as 'zpl'))).toEqual(Array(6).fill('labels'));
    expect(rawDestination('escp')).toBeNull();
    expect(rawDestination('pcl')).toBeNull();
  });

  test('takes text one byte a character, or base64, and keeps every byte', () => {
    const all = Uint8Array.from({ length: 256 }, (_, at) => at);
    expect(Array.from(rawJob.parse({ title: 'x', raw: { language: 'escpos', text: String.fromCharCode(...all) } }).raw.bytes)).toEqual(Array.from(all));
    expect(Array.from(rawJob.parse({ title: 'x', raw: { language: 'escpos', data: Buffer.from(all).toString('base64') } }).raw.bytes)).toEqual(Array.from(all));
    expect(Array.from(rawJob.parse({ title: 'x', raw: { language: 'escpos', data: 'data:application/octet-stream;base64,G0A=' } }).raw.bytes)).toEqual([0x1b, 0x40]);
  });

  test('says what is wrong with commands it will not take', () => {
    const issue = (raw: unknown, printer?: string) => {
      const parsed = rawJob.safeParse({ title: 'x', raw, printer });
      return parsed.success ? null : parsed.error.issues[0]!.message;
    };
    expect(issue({ language: 'zpl', text: '^XA^FD₹^FS^XZ' })).toContain('"₹" is not one byte');
    expect(issue({ language: 'zpl' })).toContain('one of the two');
    expect(issue({ language: 'zpl', text: '' })).toBe('no commands');
    expect(issue({ language: 'pcl', text: '\x1bE' })).toContain('only on a printer the job names');
    expect(issue({ language: 'pcl', text: '\x1bE' }, 'HP LaserJet')).toBeNull();
  });

  test('prints every copy, one after the other', () => {
    expect(Buffer.from(rawBytes(label(3))).toString('latin1')).toBe(ZPL.repeat(3));
  });
});

describe('the cash drawer', () => {
  test('opens with ESC p on the pin it is wired to', () => {
    expect(Array.from(drawerPulse({ pin: 2 }))).toEqual([0x1b, 0x70, 0, 25, 250]);
    expect(Array.from(drawerPulse({ pin: 5 }))).toEqual([0x1b, 0x70, 1, 25, 250]);
  });

  test('on a receipt printer on the network, is sent the pulse over its raw port', async () => {
    const fake = await fakePrinter();
    try {
      const printer = printerFor(agentConfig.parse({ printer: { kind: 'network', host: '127.0.0.1', port: fake.port, drawer: { pin: 5 } } }).printer);
      expect(printer.escpos).toBe(true);
      await printer.openDrawer!();
      expect(Array.from(await fake.received)).toEqual([0x1b, 0x70, 1, 25, 250]);
    } finally {
      fake.close();
    }
  });

  test('is there only when set up, and a Windows printer with one takes ESC/POS', () => {
    expect(printerFor({ kind: 'windows', name: 'TVS RP3160' })).toMatchObject({ escpos: false, openDrawer: null });
    expect(printerFor({ kind: 'windows', name: 'TVS RP3160', escpos: true }).escpos).toBe(true);
    const withDrawer = printerFor({ kind: 'windows', name: 'TVS RP3160', drawer: { pin: 2 } });
    expect(withDrawer.escpos).toBe(true);
    expect(withDrawer.openDrawer).toBeFunction();
  });

  test('in a folder, leaves a note that it would have opened', async () => {
    const path = join(folder, 'drawer');
    await printerFor({ kind: 'folder', path, columns: 48, drawer: { pin: 2 } }).openDrawer!();
    const [file] = readdirSync(path);
    expect(file).toEndWith('-Cash-drawer.txt');
    expect(readFileSync(join(path, file!), 'utf8')).toBe('Cash drawer opened (pin 2).\n');
  });
});

describe('a label printer', () => {
  test('on the network is sent the commands over its raw port', async () => {
    const fake = await fakePrinter();
    try {
      await labelPrinterFor({ kind: 'network', host: '127.0.0.1', port: fake.port, language: 'zpl' }).printRaw(label(2));
      expect((await fake.received).toString('latin1')).toBe(ZPL.repeat(2));
    } finally {
      fake.close();
    }
  });

  test('in a folder, keeps each job as a file named for its language', async () => {
    const path = join(folder, 'labels');
    const printer = labelPrinterFor({ kind: 'folder', path, language: 'zpl' });
    await printer.printRaw(label());
    expect(saveRawToFolder(rawJob.parse({ title: 'Receipt 42', raw: { language: 'escpos', text: '\x1b@' } }), path)).toEndWith('-Receipt-42.bin');
    const files = readdirSync(path).sort();
    expect(files.some((file) => file.endsWith('-Label-A-12.zpl'))).toBe(true);
    expect(readFileSync(join(path, files.find((file) => file.endsWith('.zpl'))!), 'latin1')).toBe(ZPL);
    expect((await printer.condition()).message).toBe(`Each job is saved in ${path}.`);
  });

  test('prints nothing but labels', async () => {
    const printer = labelPrinterFor({ kind: 'folder', path: folder, language: 'zpl' });
    await expect(printer.print({ title: 'x', copies: 1, lines: [{ kind: 'gap' }] })).rejects.toThrow('prints labels from an app’s own commands only');
  });

  test('has a test label in ZPL, EPL, TSPL and CPCL, in plain ASCII, and none in a language it cannot write', () => {
    for (const language of TEST_LABEL_LANGUAGES) {
      const job = testLabelJob(language, '7/12/2026, 3:04:05 PM "now"')!;
      const text = Buffer.from(job.raw.bytes).toString('latin1');
      expect(job.raw.language).toBe(language);
      expect(text).toContain('Print Companion');
      expect(text).toContain('7/12/2026, 3:04:05 PM now');
      expect(text).toMatch(/^[\x20-\x7e\r\n]*$/);
    }
    expect(Buffer.from(testLabelJob('zpl', 'x')!.raw.bytes).toString('latin1')).toStartWith('^XA\r\n');
    expect(Buffer.from(testLabelJob('cpcl', 'x')!.raw.bytes).toString('latin1')).toStartWith('! 0 200 200 210 1\r\n');
    expect(testLabelJob('dpl', 'x')).toBeNull();
  });
});

/**
 * On Windows, with PRINT_COMPANION_WINDOWS_TESTS=1: commands really sent through Windows' queue to
 * the Fax printer, which has a driver of the older kind, into a file: nothing is printed or faxed.
 * Never to any other printer.
 */
const onWindows = process.platform === 'win32' && process.env.PRINT_COMPANION_WINDOWS_TESTS === '1';
describe.skipIf(!onWindows)('on Windows', () => {
  test('commands go through the queue to the printer byte for byte, every copy', async () => {
    const out = join(folder, 'fax.bin');
    await printRawOnWindows(label(2), 'Fax', out);
    for (let wait = 0; wait < 20 && !existsSync(out); wait++) await Bun.sleep(100);
    expect(readFileSync(out, 'latin1')).toBe(ZPL.repeat(2));
  }, 60_000);

  test('a printer with a driver that would drop them refuses them, saying so', async () => {
    await expect(printRawOnWindows(label(), 'Microsoft Print to PDF', join(folder, 'never.bin'))).rejects.toThrow("'Microsoft Print to PDF' has a Windows driver that does not pass printer commands on.");
    await expect(printRawOnWindows(label(), 'No Such Printer 12345', join(folder, 'never.bin'))).rejects.toThrow("There is no printer called 'No Such Printer 12345' on this computer.");
  }, 60_000);

  test("a printer's state comes from Windows' queue", async () => {
    expect(await windowsCondition('Microsoft Print to PDF', 'x')).toMatchObject({ printer: { kind: 'windows', name: 'Microsoft Print to PDF' }, ready: true, jobs: 0 });
    expect(await windowsCondition('No Such Printer 12345', 'x')).toMatchObject({ ready: false, problems: ['not-found'] });
  }, 60_000);
});
