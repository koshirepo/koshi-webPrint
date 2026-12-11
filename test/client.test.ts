import { describe, expect, test } from 'bun:test';
import * as client from '../client/koshi-webprint';
import { agentConfig } from '../src/config';
import { PrintError, type Printer } from '../src/printers';
import {
  DEFAULT_PORT,
  FEATURES,
  PRINTER_PROBLEMS,
  PROTOCOL,
  RAW_LANGUAGES,
  type AgentStatus,
  type DocumentJob as ServerDocumentJob,
  type PrinterCondition,
  type PrinterList,
  type PrintWaiting,
  type PrintJob as ServerPrintJob,
  type RawJob as ServerRawJob,
} from '../src/protocol';
import { createHandler } from '../src/server';
import { agentState } from '../src/state';
import { fakePrinter, sentLists } from './fakes';

const SITE = 'https://app.example.com';

// The client keeps its own copy of the types, so it has no dependencies; they must say the same.
const sameJob = (job: client.PrintJob): ServerPrintJob => job;
const sameJobBack = (job: ServerPrintJob): client.PrintJob => job;
const sameStatus = (status: AgentStatus): client.WebPrintStatus => status;
const sameDocument = (job: client.DocumentJob): ServerDocumentJob => job;
const sameDocumentBack = (job: ServerDocumentJob): client.DocumentJob => job;
const samePrinters = (list: PrinterList): client.PrinterList => list;
const sameRaw = (job: client.RawJob): ServerRawJob => job;
const sameCondition = (condition: PrinterCondition): client.PrinterCondition => condition;
const sameConditionBack = (condition: client.PrinterCondition): PrinterCondition => condition;
const sameWaiting = (waiting: PrintWaiting): client.PrintWaiting => waiting;
void [sameJob, sameJobBack, sameStatus, sameDocument, sameDocumentBack, samePrinters, sameRaw, sameCondition, sameConditionBack, sameWaiting];

/** A browser on `site`, talking to Koshi webPrint that lets `allowed` print; `running: false` is none at all. */
function browser({
  site = SITE,
  allowed = [SITE],
  running = true,
  print,
  set = false,
  counter,
}: { site?: string; allowed?: string[]; running?: boolean; print?: Printer['print']; set?: boolean; counter?: Partial<PrinterCondition> } = {}) {
  const sent = sentLists();
  const named = (name: string) => fakePrinter(name, sent, { print });
  // `set`: a receipt printer that takes ESC/POS with a cash drawer, and a label printer.
  const config = agentConfig.parse({ sites: allowed, ...(set ? { labels: { kind: 'windows', name: 'Label printer', language: 'zpl' } } : {}) });
  const handle = createHandler({
    state: agentState(config, undefined, {
      printer: () => fakePrinter('Counter printer', sent, { print, escpos: set, drawer: set, condition: counter }),
      pages: () => fakePrinter('Office printer', sent),
      labels: () => fakePrinter('Label printer', sent, { language: 'zpl', condition: { ready: false, problems: ['ribbon-out'], jobs: null, message: 'Label printer is out of ribbon.' } }),
    }),
    version: '9.9.9',
    namedPrinter: named,
    listPrinters: async () => [{ name: 'Counter printer', isDefault: true }, { name: 'Office printer', isDefault: false }],
  });
  const fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    if (!running) throw new TypeError('Failed to fetch');
    const url = new URL(String(input));
    const headers = new Headers(init.headers);
    headers.set('host', url.host);
    headers.set('origin', site);
    const response = await handle(new Request(url, { method: init.method, headers, body: init.body }));
    if (init.mode === 'no-cors') return new Response(null, { status: 200 });
    // What the browser does with an answer that does not name this site.
    if (response.headers.get('access-control-allow-origin') !== site) throw new TypeError('Failed to fetch');
    return response;
  }) as typeof globalThis.fetch;
  return { fetch, ...sent };
}

const job: client.PrintJob = { title: 'Receipt 42', lines: [{ kind: 'text', text: 'Hello', bold: true }, { kind: 'rule' }, { kind: 'pair', left: 'Total', right: '10.00' }] };

describe('the client', () => {
  test('agrees with Koshi webPrint on the port, the protocol and what it prints', () => {
    expect(client.DEFAULT_PORT).toBe(DEFAULT_PORT);
    expect(client.PROTOCOL).toBe(PROTOCOL);
    const features: client.Feature[] = [...FEATURES];
    expect(features).toEqual([...FEATURES]);
    const languages: client.RawLanguage[] = [...RAW_LANGUAGES];
    const problems: client.PrinterProblem[] = [...PRINTER_PROBLEMS];
    expect([languages, problems]).toEqual([[...RAW_LANGUAGES], [...PRINTER_PROBLEMS]]);
  });

  test('finds Koshi webPrint ready for this site, and prints on it', async () => {
    const { fetch, printed } = browser();
    expect(await client.check({ fetch })).toEqual({
      state: 'ready',
      status: {
        agent: 'koshi-webprint',
        version: '9.9.9',
        protocol: PROTOCOL,
        features: [...FEATURES],
        printer: { kind: 'windows', name: 'Counter printer', escpos: false, drawer: false },
        pages: { kind: 'windows', name: 'Office printer' },
        labels: null,
      },
    });
    expect(await client.print(job, { fetch })).toEqual({ waiting: null });
    expect(printed).toHaveLength(1);
    expect(printed[0]!.title).toBe('Receipt 42');
    expect(printed[0]!.copies).toBe(1);
  });

  test('says when a job waits for a printer that cannot print yet', async () => {
    const { fetch, printed } = browser({ counter: { ready: false, problems: ['offline'], message: 'Counter printer is offline: check that it is switched on and connected.' } });
    const { waiting } = await client.print(job, { fetch });
    expect(waiting?.problems).toEqual(['offline']);
    expect(waiting?.message).toStartWith('Counter printer is offline');
    expect(printed).toHaveLength(1);
  });

  test('tells Koshi webPrint still to connect from none at all', async () => {
    expect(await client.check(browser({ allowed: [] }))).toEqual({ state: 'not-connected' });
    expect(await client.check(browser({ running: false }))).toEqual({ state: 'not-installed' });
  });

  test('says why a job did not print', async () => {
    const refused = await client.print(job, browser({ allowed: [] })).catch((error) => error);
    expect(refused).toBeInstanceOf(client.WebPrintError);
    expect(refused.code).toBe('unreachable');

    const jammed = await client.print(job, browser({ print: async () => { throw new PrintError('The printer is out of paper.'); } })).catch((error) => error);
    expect(jammed.code).toBe('print-failed');
    expect(jammed.message).toBe('The printer is out of paper.');

    const wrong = await client.print({ title: '', lines: [] }, browser()).catch((error) => error);
    expect(wrong.code).toBe('rejected');
  });

  test('prints a PDF, a picture and a web page, on the printer for pages or one it names', async () => {
    const { fetch, documents, printed } = browser();
    await client.printPdf(new Blob([new TextEncoder().encode('%PDF-1.7 certificate')]), { title: 'Certificate', page: { size: 'A4', orientation: 'landscape' } }, { fetch });
    await client.printImage(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]), { title: 'Logo', printer: 'Counter printer' }, { fetch });
    await client.printHtml('<h1>Report</h1>', { title: 'Report', page: { margins: 15 }, copies: 2 }, { fetch });
    expect(printed).toHaveLength(0);
    expect(documents.map(({ job }) => [job.title, job.document.type, job.copies])).toEqual([
      ['Certificate', 'pdf', 1],
      ['Logo', 'image', 1],
      ['Report', 'html', 2],
    ]);
    expect(Buffer.from((documents[0]!.job.document as { data: Uint8Array }).data).toString()).toBe('%PDF-1.7 certificate');
  });

  test('lists the printers, for an app that lets people choose', async () => {
    expect(await client.getPrinters(browser())).toEqual({
      printers: [
        { name: 'Counter printer', default: true },
        { name: 'Office printer', default: false },
      ],
      printer: { kind: 'windows', name: 'Counter printer', escpos: false, drawer: false },
      pages: { kind: 'windows', name: 'Office printer' },
      labels: null,
    });
  });

  test('tells what a version from before documents can print', async () => {
    const old = (async () => Response.json({ agent: 'koshi-webprint', version: '0.3.0', protocol: 1, printer: { kind: 'windows', name: 'POS-80' } })) as unknown as typeof fetch;
    const status = await client.getStatus({ fetch: old });
    expect(status.features).toEqual(['lines']);
    expect(status.pages).toEqual({ kind: 'windows', name: 'POS-80' });
    expect(status.printer).toEqual({ kind: 'windows', name: 'POS-80', escpos: false, drawer: false });
    expect(status.labels).toBeNull();
    expect(client.supports(status, 'lines')).toBe(true);
    expect(client.supports(status, 'pdf')).toBe(false);
    expect(client.supports(status, 'raw')).toBe(false);
  });

  test('sends a printer its own commands: text one byte a character, or bytes', async () => {
    const { fetch, raw } = browser({ set: true });
    await client.printRaw('zpl', '^XA^FO40,40^FDShelf A-12^FS^XZ', { title: 'Label A-12', copies: 2 }, { fetch });
    await client.printRaw('escpos', new Uint8Array([0x1b, 0x40, 0x1d, 0x56, 0x42, 0x03]), { title: 'Cut' }, { fetch });
    await client.printRaw('escp', '\x1b@Invoice\x0c', { title: 'Invoice', printer: 'Dot matrix' }, { fetch });
    expect(raw.map((job) => [job.title, job.on, job.copies, Buffer.from(job.raw.bytes).toString('latin1')])).toEqual([
      ['Label A-12', 'Label printer', 2, '^XA^FO40,40^FDShelf A-12^FS^XZ'],
      ['Cut', 'Counter printer', 1, '\x1b@\x1dVB\x03'],
      ['Invoice', 'Dot matrix', 1, '\x1b@Invoice\x0c'],
    ]);
  });

  test('opens the cash drawer, and reads how a printer is', async () => {
    const { fetch, drawers } = browser({ set: true });
    expect((await client.getStatus({ fetch })).printer).toEqual({ kind: 'windows', name: 'Counter printer', escpos: true, drawer: true });
    await client.openDrawer({ fetch });
    expect(drawers).toEqual(['Counter printer']);
    expect(await client.getPrinterStatus('receipts', { fetch })).toMatchObject({ ready: true, problems: [], message: 'Counter printer is ready.' });
    expect(await client.getPrinterStatus('labels', { fetch })).toEqual({ printer: { kind: 'windows', name: 'Label printer' }, ready: false, problems: ['ribbon-out'], jobs: null, message: 'Label printer is out of ribbon.' });
    expect((await client.getPrinterStatus({ printer: 'Office printer' }, { fetch })).printer.name).toBe('Office printer');
  });

  test('says when what a job needs is not set up on that computer', async () => {
    const options = browser();
    for (const attempt of [client.printRaw('tspl', 'CLS\r\nPRINT 1\r\n', { title: 'Label' }, options), client.openDrawer(options), client.getPrinterStatus('labels', options)]) {
      const error = await attempt.catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(client.WebPrintError);
      expect((error as client.WebPrintError).code).toBe('not-set-up');
    }
    const wide = await client.printRaw('zpl', '^XA^FD₹^FS^XZ', { title: 'Label' }, browser({ set: true })).catch((caught: unknown) => caught);
    expect((wide as client.WebPrintError).code).toBe('rejected');
  });

  test('turns files into base64 Koshi webPrint reads', async () => {
    const bytes = new Uint8Array(100_000).map((_, at) => at % 256);
    expect(await client.toBase64(bytes)).toBe(Buffer.from(bytes).toString('base64'));
    expect(await client.toBase64(new Blob([bytes]))).toBe(Buffer.from(bytes).toString('base64'));
    expect(await client.toBase64('data:application/pdf;base64,JVBERi0=')).toBe('data:application/pdf;base64,JVBERi0=');
  });

  test('links to Koshi webPrint on this computer alone', () => {
    expect(client.webPrintUrl()).toBe('http://127.0.0.1:17777');
    expect(client.settingsUrl(18000)).toBe('http://127.0.0.1:18000/settings');
    expect(client.connectUrl({ site: 'https://app.example.com' })).toBe('http://127.0.0.1:17777/settings?site=https%3A%2F%2Fapp.example.com');
    expect(client.DOWNLOAD_URL).toEndWith('/releases/latest/download/koshi-webprint-setup.exe');
  });
});
