import { describe, expect, test } from 'bun:test';
import { agentConfig, type AgentConfigInput } from '../src/config';
import { PrintError, type Printer } from '../src/printers';
import { bodyText, createHandler, oneAtATime } from '../src/server';
import { agentState } from '../src/state';
import { fakePrinter, sentLists, type FakeOptions } from './fakes';

const SITE = 'https://greenwood.example.com';

interface AgentSetup {
  print?: Printer['print'];
  printDocument?: Printer['printDocument'];
  /** How the counter's printer is set up: ESC/POS, a drawer, on the network. */
  counter?: FakeOptions;
  /** A label printer, set up when given. */
  labels?: FakeOptions;
}

/** Koshi webPrint whose printers keep what they are sent: the counter's, the office's, the labels', and any a job names. */
function agent({ print, printDocument, counter = {}, labels }: AgentSetup = {}) {
  const sent = sentLists();
  const named = (name: string) => fakePrinter(name, sent, { print, printDocument });
  const config: AgentConfigInput = { sites: [SITE], ...(labels ? { labels: { kind: 'windows', name: 'Label printer', language: labels.language ?? 'zpl' } } : {}) };
  const state = agentState(agentConfig.parse(config), undefined, {
    printer: () => fakePrinter('Counter printer', sent, { print, ...counter }),
    pages: () => fakePrinter('Office printer', sent, { printDocument }),
    labels: () => fakePrinter('Label printer', sent, labels),
  });
  const handle = createHandler({ state, version: '9.9.9', namedPrinter: named, listPrinters: async () => [{ name: 'Counter printer', isDefault: true }, { name: 'Office printer', isDefault: false }] });
  return { handle, state, ...sent };
}

const request = (path: string, init: RequestInit & { origin?: string | null; host?: string } = {}) => {
  const { origin = SITE, host = '127.0.0.1:17777', ...rest } = init;
  const headers = new Headers(rest.headers);
  headers.set('host', host);
  if (origin) headers.set('origin', origin);
  return new Request(`http://127.0.0.1:17777${path}`, { ...rest, headers });
};

const job = { title: 'Receipt RCT-1', lines: [{ kind: 'text', text: 'Hello' }] };
const post = (body: unknown, init: { origin?: string | null; contentType?: string } = {}) =>
  request('/print', { method: 'POST', origin: init.origin, headers: { 'content-type': init.contentType ?? 'application/json' }, body: typeof body === 'string' ? body : JSON.stringify(body) });

describe('who may use the agent', () => {
  test('the site it was set up for reads its status', async () => {
    const response = await agent().handle(request('/status'));
    expect(response.status).toBe(200);
    expect(response.headers.get('access-control-allow-origin')).toBe(SITE);
    expect(await response.json()).toEqual({
      agent: 'koshi-webprint',
      version: '9.9.9',
      protocol: 1,
      features: ['lines', 'pdf', 'image', 'html', 'printers', 'page-options', 'raw', 'drawer', 'printer-status'],
      printer: { kind: 'windows', name: 'Counter printer', escpos: false, drawer: false },
      pages: { kind: 'windows', name: 'Office printer' },
      labels: null,
    });
  });

  test('the status says what is set up: ESC/POS, a cash drawer, a label printer', async () => {
    const response = await agent({ counter: { kind: 'network', escpos: true, drawer: true }, labels: { language: 'tspl' } }).handle(request('/status'));
    expect(await response.json()).toMatchObject({
      printer: { kind: 'network', name: 'Counter printer', escpos: true, drawer: true },
      labels: { kind: 'windows', name: 'Label printer', language: 'tspl' },
    });
  });

  test('another site is refused, and told nothing it could read', async () => {
    const { handle, printed } = agent();
    for (const response of [await handle(request('/status', { origin: 'https://evil.example.net' })), await handle(post(job, { origin: 'https://evil.example.net' }))]) {
      expect(response.status).toBe(403);
      expect(response.headers.get('access-control-allow-origin')).toBeNull();
    }
    expect(printed).toHaveLength(0);
  });

  test('a request without a site cannot print', async () => {
    const { handle, printed } = agent();
    expect((await handle(post(job, { origin: null }))).status).toBe(403);
    expect(printed).toHaveLength(0);
  });

  test('a request addressed to another name is refused, so a site pointing its name here gets nowhere', async () => {
    const { handle, printed } = agent();
    expect((await handle(request('/status', { host: 'evil.example.net:17777' }))).status).toBe(421);
    expect(printed).toHaveLength(0);
  });

  test('the browser may ask first, for a public site reaching this computer', async () => {
    const response = await agent().handle(request('/print', { method: 'OPTIONS', headers: { 'access-control-request-method': 'POST', 'access-control-request-private-network': 'true' } }));
    expect(response.status).toBe(204);
    expect(response.headers.get('access-control-allow-origin')).toBe(SITE);
    expect(response.headers.get('access-control-allow-headers')).toBe('Content-Type');
    expect(response.headers.get('access-control-allow-private-network')).toBe('true');
  });

  test('someone opening the address in a browser is taken to the settings page', async () => {
    const response = await agent().handle(request('/', { origin: null }));
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe('/settings');
  });

  test('every answer says it comes from the agent, so the installer can tell it from another program', async () => {
    const { handle } = agent();
    for (const response of [await handle(request('/status')), await handle(request('/', { origin: null })), await handle(request('/status', { origin: 'https://evil.example.net' }))]) {
      expect(response.headers.get('x-koshi-webprint')).toBe('9.9.9');
    }
  });

  test('a site allowed on the settings page may print at once, and one removed may not', async () => {
    const { handle, state } = agent();
    const other = 'https://oakridge.example.com';
    expect((await handle(request('/status', { origin: other }))).status).toBe(403);
    state.update((current) => ({ ...current, sites: [...current.sites, other] }));
    expect((await handle(request('/status', { origin: other }))).status).toBe(200);
    state.update((current) => ({ ...current, sites: [] }));
    expect((await handle(request('/status'))).status).toBe(403);
  });
});

const PDF = Buffer.from('%PDF-1.7\n%fake\n').toString('base64');
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64');

describe('documents', () => {
  test('a PDF prints on the printer for pages, with what the job says about the page', async () => {
    const { handle, documents, printed } = agent();
    const response = await handle(post({ title: 'Certificate', document: { type: 'pdf', data: PDF }, page: { size: 'A4', orientation: 'landscape', margins: 10, color: 'mono' }, copies: 2 }));
    expect(response.status).toBe(200);
    expect(printed).toHaveLength(0);
    const [sent] = documents;
    expect(sent!.on).toBe('Office printer');
    expect(sent!.origin).toBe(SITE);
    expect(sent!.job.copies).toBe(2);
    expect(sent!.job.page).toEqual({ size: 'A4', orientation: 'landscape', margins: 10, color: 'mono' });
    expect(sent!.job.document.type).toBe('pdf');
    expect(Buffer.from((sent!.job.document as { data: Uint8Array }).data).toString()).toStartWith('%PDF-');
  });

  test('a picture may come as a data address, and a web page as it is', async () => {
    const { handle, documents } = agent();
    expect((await handle(post({ title: 'Logo', document: { type: 'image', data: `data:image/png;base64,${PNG}` } }))).status).toBe(200);
    expect((await handle(post({ title: 'Letter', document: { type: 'html', html: '<p>Dear parent</p>' }, printer: 'Counter printer' }))).status).toBe(200);
    expect(documents.map((one) => [one.job.document.type, one.on])).toEqual([
      ['image', 'Office printer'],
      ['html', 'Counter printer'],
    ]);
  });

  test('a document that is not what it says is refused before anything prints', async () => {
    const { handle, documents } = agent();
    for (const document of [
      { type: 'pdf', data: PNG },
      { type: 'image', data: PDF },
      { type: 'pdf', data: 'not base64 at all!' },
      { type: 'word', data: PDF },
      { type: 'html', html: '' },
    ]) {
      expect((await handle(post({ title: 'x', document }))).status).toBe(422);
    }
    expect((await handle(post({ title: 'x', document: { type: 'pdf', data: PDF }, page: { size: 'B9' } }))).status).toBe(422);
    expect((await handle(post({ title: 'x', document: { type: 'pdf', data: PDF }, page: { margins: 500 } }))).status).toBe(422);
    expect(documents).toHaveLength(0);
  });

  test('a large document is taken, and one past the limit is not', async () => {
    const { handle, documents } = agent();
    const big = Buffer.alloc(5 * 1024 * 1024, 0x20);
    big.write('%PDF-');
    expect((await handle(post({ title: 'Report', document: { type: 'pdf', data: big.toString('base64') } }))).status).toBe(200);
    const tooLarge = await handle(post(`{"title":"x","document":{"type":"pdf","data":"${'A'.repeat(35 * 1024 * 1024)}"}}`));
    expect(tooLarge.status).toBe(413);
    // In words the site can read, so it does not take Koshi webPrint for gone.
    expect(tooLarge.headers.get('access-control-allow-origin')).toBe(SITE);
    expect(((await tooLarge.json()) as { error: string }).error).toBe('too_large');
    expect(documents).toHaveLength(1);
  });

  test('a body is measured in bytes, and read to its end when it is too large', async () => {
    expect(await bodyText(new Request('http://x/', { method: 'POST', body: 'é'.repeat(4) }), 8)).toBe('éééé');
    expect(await bodyText(new Request('http://x/', { method: 'POST', body: 'é'.repeat(5) }), 8)).toBeNull();
    expect(await bodyText(new Request('http://x/', { method: 'POST' }), 8)).toBe('');
  });

  test('a printer problem with a document comes back in words', async () => {
    const { handle } = agent({
      printDocument: async () => {
        throw new PrintError('Office printer has no A3 paper.');
      },
    });
    const response = await handle(post({ title: 'Poster', document: { type: 'pdf', data: PDF }, page: { size: 'A3' } }));
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: 'print_failed', message: 'Office printer has no A3 paper.' });
  });

  test('a site that may print reads which printers there are, and another site does not', async () => {
    const { handle } = agent();
    const response = await handle(request('/printers'));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      printers: [
        { name: 'Counter printer', default: true },
        { name: 'Office printer', default: false },
      ],
      printer: { kind: 'windows', name: 'Counter printer', escpos: false, drawer: false },
      pages: { kind: 'windows', name: 'Office printer' },
      labels: null,
    });
    expect((await handle(request('/printers', { origin: 'https://evil.example.net' }))).status).toBe(403);
  });
});

const ZPL = '^XA^FO40,40^A0N,40,40^FDShelf A-12^FS^XZ';

describe("a printer's own commands", () => {
  test('a label in ZPL goes to the printer for labels, byte for byte', async () => {
    const { handle, raw, printed } = agent({ labels: {} });
    const response = await handle(post({ title: 'Label A-12', raw: { language: 'zpl', text: ZPL }, copies: 3 }));
    expect(response.status).toBe(200);
    expect(printed).toHaveLength(0);
    expect(raw).toHaveLength(1);
    expect(raw[0]!.on).toBe('Label printer');
    expect(raw[0]!.copies).toBe(3);
    expect(Buffer.from(raw[0]!.raw.bytes).toString('latin1')).toBe(ZPL);
  });

  test('ESC/POS goes to the receipt printer, as base64 or as text of single bytes', async () => {
    const { handle, raw } = agent({ counter: { escpos: true } });
    const bytes = [0x1b, 0x40, 0x48, 0x69, 0x0a, 0x1d, 0x56, 0x42, 0x03, 0xfa];
    expect((await handle(post({ title: 'Receipt', raw: { language: 'escpos', data: Buffer.from(bytes).toString('base64') } }))).status).toBe(200);
    expect((await handle(post({ title: 'Receipt', raw: { language: 'escpos', text: String.fromCharCode(...bytes) } }))).status).toBe(200);
    expect(raw.map((job) => [job.on, Array.from(job.raw.bytes)])).toEqual([
      ['Counter printer', bytes],
      ['Counter printer', bytes],
    ]);
  });

  test('is refused when what it needs is not set up, saying what to set up', async () => {
    const { handle, raw } = agent();
    const label = await handle(post({ title: 'Label', raw: { language: 'tspl', text: 'CLS\r\nPRINT 1\r\n' } }));
    expect(label.status).toBe(409);
    expect(await label.json()).toEqual({ error: 'not_set_up', message: expect.stringContaining('No printer for labels') });
    // A printer on this computer may be a page printer: ESC/POS waits until it is said to be a receipt printer.
    const receipt = await handle(post({ title: 'Receipt', raw: { language: 'escpos', text: '\x1b@Hi\n' } }));
    expect(receipt.status).toBe(409);
    expect(((await receipt.json()) as { message: string }).message).toContain('ESC/POS');
    expect(raw).toHaveLength(0);
  });

  test('may go to a printer the job names, and must for a language with no printer set up for it', async () => {
    const { handle, raw } = agent();
    expect((await handle(post({ title: 'Invoice', raw: { language: 'escp', text: '\x1b@Invoice\x0c' }, printer: 'Dot matrix' }))).status).toBe(200);
    expect(raw[0]!.on).toBe('Dot matrix');
    const unnamed = await handle(post({ title: 'Invoice', raw: { language: 'escp', text: '\x1b@Invoice\x0c' } }));
    expect(unnamed.status).toBe(422);
    expect(((await unnamed.json()) as { message: string }).message).toContain('printer: ESC/P (dot-matrix printers) commands print only on a printer the job names');
  });

  test('commands that are not what they should be are refused before anything prints', async () => {
    const { handle, raw } = agent({ labels: {} });
    for (const commands of [
      { language: 'zpl' },
      { language: 'zpl', text: ZPL, data: 'XlhB' },
      { language: 'zpl', text: '' },
      { language: 'zpl', text: '^XA^FDप्रिंट^FS^XZ' },
      { language: 'zpl', data: 'not base64!' },
      { language: 'postscript', text: '%!PS' },
    ]) {
      expect((await handle(post({ title: 'Label', raw: commands }))).status).toBe(422);
    }
    expect(raw).toHaveLength(0);
  });

  test('a problem on the label printer comes back in words', async () => {
    const { handle } = agent({
      labels: {
        printRaw: async () => {
          throw new PrintError('The printer at 192.168.1.60:9100 could not be reached.');
        },
      },
    });
    const response = await handle(post({ title: 'Label', raw: { language: 'zpl', text: ZPL } }));
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: 'print_failed', message: 'The printer at 192.168.1.60:9100 could not be reached.' });
  });
});

describe('the cash drawer', () => {
  test('opens for a site that may print, when one is set up', async () => {
    const { handle, drawers } = agent({ counter: { escpos: true, drawer: true } });
    const response = await handle(request('/drawer', { method: 'POST' }));
    expect(response.status).toBe(200);
    expect(response.headers.get('access-control-allow-origin')).toBe(SITE);
    expect(drawers).toEqual(['Counter printer']);
  });

  test('without one set up, the site is told so', async () => {
    const response = await agent().handle(request('/drawer', { method: 'POST' }));
    expect(response.status).toBe(409);
    expect(((await response.json()) as { message: string }).message).toContain('No cash drawer is set up');
  });

  test('another site cannot open it', async () => {
    const { handle, drawers } = agent({ counter: { drawer: true } });
    expect((await handle(request('/drawer', { method: 'POST', origin: 'https://evil.example.net' }))).status).toBe(403);
    expect((await handle(request('/drawer', { method: 'POST', origin: null }))).status).toBe(403);
    expect(drawers).toHaveLength(0);
  });
});

describe("a printer's status", () => {
  test('is the receipt printer’s unless another is asked for', async () => {
    const { handle } = agent({ counter: { condition: { ready: false, problems: ['paper-out'], message: 'Counter printer is out of paper.' } }, labels: {} });
    const receipts = await handle(request('/printer-status'));
    expect(receipts.status).toBe(200);
    expect(await receipts.json()).toEqual({ printer: { kind: 'windows', name: 'Counter printer' }, ready: false, problems: ['paper-out'], jobs: 0, message: 'Counter printer is out of paper.' });
    expect(((await (await handle(request('/printer-status?for=pages'))).json()) as { printer: { name: string } }).printer.name).toBe('Office printer');
    expect(((await (await handle(request('/printer-status?for=labels'))).json()) as { printer: { name: string } }).printer.name).toBe('Label printer');
    expect(((await (await handle(request(`/printer-status?printer=${encodeURIComponent('Dot matrix')}`))).json()) as { printer: { name: string } }).printer.name).toBe('Dot matrix');
  });

  test('of a label printer not set up, or of something else, is refused', async () => {
    const { handle } = agent();
    expect((await handle(request('/printer-status?for=labels'))).status).toBe(409);
    expect((await handle(request('/printer-status?for=fax'))).status).toBe(400);
    expect((await handle(request('/printer-status', { origin: 'https://evil.example.net' }))).status).toBe(403);
  });

  test('a printer on the network is not asked while it prints, as it would not answer', async () => {
    let release = () => {};
    const printing = new Promise<void>((done) => (release = done));
    const { handle } = agent({ counter: { kind: 'network', escpos: true, print: () => printing } });
    const job = handle(post({ title: 'Receipt', lines: [{ kind: 'text', text: 'Hi' }] }));
    await Bun.sleep(10);
    const during = (await (await handle(request('/printer-status'))).json()) as { message: string; ready: boolean };
    expect(during).toMatchObject({ ready: true, message: 'Counter printer is printing.' });
    release();
    expect((await job).status).toBe(200);
    const after = (await (await handle(request('/printer-status'))).json()) as { message: string };
    expect(after.message).toBe('Counter printer is ready.');
  });

  test('is asked once for everyone who asks within a few seconds', async () => {
    let asked = 0;
    const { handle } = agent({
      counter: {
        condition: {},
        onCondition: async () => {
          asked += 1;
          await Bun.sleep(20);
        },
      },
    });
    const answers = await Promise.all([1, 2, 3].map(() => handle(request('/printer-status'))));
    expect(answers.map((answer) => answer.status)).toEqual([200, 200, 200]);
    await handle(request('/printer-status'));
    expect(asked).toBe(1);
  });
});

describe('a job for a printer that cannot print now', () => {
  const off = { ready: false, problems: ['offline' as const], message: 'Counter printer is offline: check that it is switched on and connected.' };

  test('is taken, and the answer says it waits in the print queue, and why', async () => {
    const { handle, printed } = agent({ counter: { condition: off } });
    const response = await handle(post(job));
    expect(response.status).toBe(200);
    const answer = (await response.json()) as { ok: boolean; waiting: { problems: string[]; message: string } };
    expect(answer.ok).toBe(true);
    expect(answer.waiting.problems).toEqual(['offline']);
    expect(answer.waiting.message).toStartWith(off.message);
    expect(answer.waiting.message).toContain('print queue');
    expect(printed).toHaveLength(1);
  });

  test('is told of only for the printer the job goes to', async () => {
    const { handle } = agent({ counter: { condition: off } });
    // The office printer is ready, so a document on it is not said to wait; nor a job naming a printer that is.
    expect(await (await handle(post({ title: 'Report', document: { type: 'html', html: '<p>Hi</p>' } }))).json()).toEqual({ ok: true });
    const named = await handle(post({ ...job, printer: 'Counter printer' }));
    expect(((await named.json()) as { waiting?: unknown }).waiting).toBeUndefined();
  });

  test('on the network or in a folder is not asked about: it fails outright, or is saved', async () => {
    let asked = 0;
    const { handle } = agent({ counter: { kind: 'network', condition: off, onCondition: async () => void (asked += 1) } });
    expect(await (await handle(post(job))).json()).toEqual({ ok: true });
    expect(asked).toBe(0);
  });

  test('that fails is answered as a failure, however the printer is', async () => {
    const { handle } = agent({
      counter: { condition: off },
      print: async () => {
        throw new PrintError('There is no printer called POS-80 on this computer.');
      },
    });
    expect((await handle(post(job))).status).toBe(502);
  });
});

describe('printing', () => {
  test('a job is checked and printed', async () => {
    const { handle, printed } = agent();
    const response = await handle(post(job));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(printed).toEqual([{ title: 'Receipt RCT-1', copies: 1, lines: [{ kind: 'text', text: 'Hello', align: 'left', bold: false, large: false }], on: 'Counter printer' }]);
  });

  test('a job may name the printer it goes to', async () => {
    const { handle, printed } = agent();
    expect((await handle(post({ ...job, printer: 'Office printer' }))).status).toBe(200);
    expect(printed[0]!.on).toBe('Office printer');
  });

  test('only JSON is taken, so a page cannot post a form at it', async () => {
    const { handle, printed } = agent();
    expect((await handle(post(job, { contentType: 'text/plain' }))).status).toBe(415);
    expect(printed).toHaveLength(0);
  });

  test('a job Koshi webPrint does not understand is refused, saying what is wrong', async () => {
    const { handle, printed } = agent();
    expect((await handle(post('{ nope'))).status).toBe(400);
    expect((await handle(post({ title: 'x', lines: [{ kind: 'barcode' }] }))).status).toBe(422);
    const empty = await handle(post({ title: 'x', lines: [] }));
    expect(empty.status).toBe(422);
    expect(((await empty.json()) as { message: string }).message).toContain('(lines: ');
    expect(printed).toHaveLength(0);
  });

  test('a printer problem comes back in words the cashier can act on', async () => {
    const { handle } = agent({
      print: async () => {
        throw new PrintError('There is no printer called POS-80 on this computer.');
      },
    });
    const response = await handle(post(job));
    expect(response.status).toBe(502);
    expect(response.headers.get('access-control-allow-origin')).toBe(SITE);
    expect(await response.json()).toEqual({ error: 'print_failed', message: 'There is no printer called POS-80 on this computer.' });
  });

  test('anything else that goes wrong is not shown as it is', async () => {
    const { handle } = agent({
      print: async () => {
        throw new Error('EPERM C:\\Users\\someone\\secret');
      },
    });
    expect(await (await handle(post(job))).json()).toEqual({ error: 'print_failed', message: 'The job could not be printed.' });
  });

  test('jobs print one after another, even when they arrive together', async () => {
    const queue = oneAtATime();
    const order: string[] = [];
    const slow = (name: string, ms: number) => queue(async () => {
      order.push(`start ${name}`);
      await Bun.sleep(ms);
      order.push(`end ${name}`);
    });
    const failing = queue(async () => {
      throw new Error('jammed');
    });
    await Promise.all([slow('a', 20), failing.catch(() => undefined), slow('b', 1)]);
    expect(order).toEqual(['start a', 'end a', 'start b', 'end b']);
  });
});
