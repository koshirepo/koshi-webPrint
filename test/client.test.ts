import { describe, expect, test } from 'bun:test';
import * as client from '../client/print-companion';
import { agentConfig } from '../src/config';
import { PrintError, type Printer } from '../src/printers';
import { DEFAULT_PORT, FEATURES, PROTOCOL, type AgentStatus, type DocumentJob as ServerDocumentJob, type PrinterList, type PrintJob as ServerPrintJob, type PrintedDocumentJob, type PrintedJob } from '../src/protocol';
import { createHandler } from '../src/server';
import { agentState } from '../src/state';

const SITE = 'https://app.example.com';

// The client keeps its own copy of the types, so it has no dependencies; they must say the same.
const sameJob = (job: client.PrintJob): ServerPrintJob => job;
const sameJobBack = (job: ServerPrintJob): client.PrintJob => job;
const sameStatus = (status: AgentStatus): client.CompanionStatus => status;
const sameDocument = (job: client.DocumentJob): ServerDocumentJob => job;
const sameDocumentBack = (job: ServerDocumentJob): client.DocumentJob => job;
const samePrinters = (list: PrinterList): client.PrinterList => list;
void [sameJob, sameJobBack, sameStatus, sameDocument, sameDocumentBack, samePrinters];

/** A browser on `site`, talking to a companion that lets `allowed` print; `running: false` is none at all. */
function browser({ site = SITE, allowed = [SITE], running = true, print }: { site?: string; allowed?: string[]; running?: boolean; print?: Printer['print'] } = {}) {
  const printed: PrintedJob[] = [];
  const documents: PrintedDocumentJob[] = [];
  const printer = (name: string): Printer => ({ kind: 'windows', name, print: async (job) => (await print?.(job), void printed.push(job)), printDocument: async (job) => void documents.push(job) });
  const handle = createHandler({
    state: agentState(agentConfig.parse({ sites: allowed }), undefined, () => printer('Counter printer'), () => printer('Office printer')),
    version: '9.9.9',
    namedPrinter: printer,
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
  return { fetch, printed, documents };
}

const job: client.PrintJob = { title: 'Receipt 42', lines: [{ kind: 'text', text: 'Hello', bold: true }, { kind: 'rule' }, { kind: 'pair', left: 'Total', right: '10.00' }] };

describe('the client', () => {
  test('agrees with the companion on the port, the protocol and what it prints', () => {
    expect(client.DEFAULT_PORT).toBe(DEFAULT_PORT);
    expect(client.PROTOCOL).toBe(PROTOCOL);
    const features: client.Feature[] = [...FEATURES];
    expect(features).toEqual([...FEATURES]);
  });

  test('finds a companion ready for this site, and prints on it', async () => {
    const { fetch, printed } = browser();
    expect(await client.check({ fetch })).toEqual({
      state: 'ready',
      status: { agent: 'print-companion', version: '9.9.9', protocol: PROTOCOL, features: [...FEATURES], printer: { kind: 'windows', name: 'Counter printer' }, pages: { kind: 'windows', name: 'Office printer' } },
    });
    await client.print(job, { fetch });
    expect(printed).toHaveLength(1);
    expect(printed[0]!.title).toBe('Receipt 42');
    expect(printed[0]!.copies).toBe(1);
  });

  test('tells a companion still to connect from none at all', async () => {
    expect(await client.check(browser({ allowed: [] }))).toEqual({ state: 'not-connected' });
    expect(await client.check(browser({ running: false }))).toEqual({ state: 'not-installed' });
  });

  test('says why a job did not print', async () => {
    const refused = await client.print(job, browser({ allowed: [] })).catch((error) => error);
    expect(refused).toBeInstanceOf(client.PrintCompanionError);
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
    expect(documents.map((job) => [job.title, job.document.type, job.copies])).toEqual([
      ['Certificate', 'pdf', 1],
      ['Logo', 'image', 1],
      ['Report', 'html', 2],
    ]);
    expect(Buffer.from((documents[0]!.document as { data: Uint8Array }).data).toString()).toBe('%PDF-1.7 certificate');
  });

  test('lists the printers, for an app that lets people choose', async () => {
    expect(await client.getPrinters(browser())).toEqual({
      printers: [
        { name: 'Counter printer', default: true },
        { name: 'Office printer', default: false },
      ],
      printer: { kind: 'windows', name: 'Counter printer' },
      pages: { kind: 'windows', name: 'Office printer' },
    });
  });

  test('tells what a companion from before documents can print', async () => {
    const old = (async () => Response.json({ agent: 'print-companion', version: '0.3.0', protocol: 1, printer: { kind: 'windows', name: 'POS-80' } })) as unknown as typeof fetch;
    const status = await client.getStatus({ fetch: old });
    expect(status.features).toEqual(['lines']);
    expect(status.pages).toEqual({ kind: 'windows', name: 'POS-80' });
    expect(client.supports(status, 'lines')).toBe(true);
    expect(client.supports(status, 'pdf')).toBe(false);
  });

  test('turns files into base64 the companion reads', async () => {
    const bytes = new Uint8Array(100_000).map((_, at) => at % 256);
    expect(await client.toBase64(bytes)).toBe(Buffer.from(bytes).toString('base64'));
    expect(await client.toBase64(new Blob([bytes]))).toBe(Buffer.from(bytes).toString('base64'));
    expect(await client.toBase64('data:application/pdf;base64,JVBERi0=')).toBe('data:application/pdf;base64,JVBERi0=');
  });

  test('links to the companion on this computer alone', () => {
    expect(client.companionUrl()).toBe('http://127.0.0.1:17777');
    expect(client.settingsUrl(18000)).toBe('http://127.0.0.1:18000/settings');
    expect(client.connectUrl({ site: 'https://app.example.com' })).toBe('http://127.0.0.1:17777/settings?site=https%3A%2F%2Fapp.example.com');
    expect(client.DOWNLOAD_URL).toEndWith('/releases/latest/download/print-companion-setup.exe');
  });
});
