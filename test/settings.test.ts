import { describe, expect, test } from 'bun:test';
import type { PrintedDocumentJob, PrintedJob, PrintedRawJob, PrinterCondition } from '../src/protocol';
import { agentConfig, type AgentConfigInput } from '../src/config';
import { PrintError, labelPrinterFor, pagePrinterFor, printerFor, type Printer } from '../src/printers';
import { createHandler } from '../src/server';
import { agentState } from '../src/state';

const HOME = 'http://127.0.0.1:17777';

interface Extra {
  printRaw?: Printer['printRaw'];
  openDrawer?: () => Promise<void>;
  /** How each printer says it is, by its name. Ready unless said. */
  conditions?: Record<string, Partial<PrinterCondition>>;
}

/** Printers that keep what they are sent, and never print: this computer's default printer may be a real one. */
function agent(initial: AgentConfigInput = {}, print?: Printer['print'], printDocument?: Printer['printDocument'], extra: Extra = {}) {
  const printed: PrintedJob[] = [];
  const documents: PrintedDocumentJob[] = [];
  const raw: (PrintedRawJob & { on: string })[] = [];
  const drawers: string[] = [];
  const saved: unknown[] = [];
  /** The real printer as set up, keeping what it is sent; asked how it is, it says what the test says. */
  const quiet = (printer: Printer): Printer => ({
    ...printer,
    print: async () => {
      throw new Error('not the printer for lines');
    },
    printDocument: async () => {
      throw new Error('not the printer for documents');
    },
    printRaw: async (job) => {
      if (extra.printRaw) await extra.printRaw(job);
      raw.push({ ...job, on: printer.name });
    },
    openDrawer: printer.openDrawer
      ? async () => {
          if (extra.openDrawer) await extra.openDrawer();
          drawers.push(printer.name);
        }
      : null,
    condition: async () => ({ printer: { kind: printer.kind, name: printer.name }, ready: true, problems: [], jobs: 0, message: `${printer.name} is ready.`, ...extra.conditions?.[printer.name] }),
  });
  const state = agentState(
    agentConfig.parse(initial),
    (next) => {
      saved.push(next);
      return agentConfig.parse(next);
    },
    {
      printer: (config) => ({
        ...quiet(printerFor(config)),
        print: async (job) => {
          if (print) await print(job);
          printed.push(job);
        },
      }),
      pages: (config) => ({
        ...quiet(pagePrinterFor(config)),
        printDocument: async (job) => {
          if (printDocument) await printDocument(job, null);
          documents.push(job);
        },
      }),
      labels: (config) => quiet(labelPrinterFor(config)),
    },
  );
  const handle = createHandler({ state, version: '0.2.0', listPrinters: async () => [{ name: 'EPSON L130 Series', isDefault: true }, { name: 'TVS RP3160', isDefault: false }, { name: 'TSC TE244', isDefault: false }] });
  return { handle, state, printed, documents, raw, drawers, saved };
}

const get = (path: string) => new Request(`${HOME}${path}`, { headers: { host: '127.0.0.1:17777' } });
const send = (path: string, fields: Record<string, string>, origin: string | null = HOME, fetchSite: string | null = 'same-origin') => {
  const headers: Record<string, string> = { host: '127.0.0.1:17777', 'content-type': 'application/x-www-form-urlencoded' };
  if (origin) headers.origin = origin;
  if (fetchSite) headers['sec-fetch-site'] = fetchSite;
  return new Request(`${HOME}${path}`, { method: 'POST', headers, body: new URLSearchParams(fields).toString() });
};

/** Sends a form and follows the agent back to its page, as a browser does. */
async function submit(handle: (request: Request) => Promise<Response>, path: string, fields: Record<string, string>): Promise<string> {
  const response = await handle(send(path, fields));
  expect(response.status).toBe(303);
  return (await handle(get(response.headers.get('location')!))).text();
}

describe('the settings page', () => {
  test('shows the printer, the printers Windows has, and the sites, and cannot be framed or run script', async () => {
    const { handle } = agent({ sites: ['https://greenwood.example.com'] });
    const response = await handle(get('/settings'));
    expect(response.status).toBe(200);
    const csp = response.headers.get('content-security-policy')!;
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toContain('script-src');
    expect(csp).toContain("default-src 'none'");
    expect(response.headers.get('x-frame-options')).toBe('DENY');
    // With no-referrer, the browser sends the page's own forms as `Origin: null`, and they are refused.
    expect(response.headers.get('referrer-policy')).toBe('same-origin');
    const html = await response.text();
    expect(html).toContain('The default printer (EPSON L130 Series)');
    expect(html).toContain('<option value="TVS RP3160">TVS RP3160</option>');
    expect(html).toContain('https://greenwood.example.com');
    expect(html).not.toContain('<script');
  });

  test('a printer whose name has two spaces in a row is saved by its name as it is', async () => {
    const { handle, state } = agent();
    const listed = createHandler({ state, version: '0.2.0', listPrinters: async () => [{ name: 'POS  80', isDefault: false }] });
    expect(await (await listed(get('/settings'))).text()).toContain('<option value="POS  80">POS  80</option>');
    await submit(handle, '/settings/printer', { kind: 'windows', name: 'POS  80' });
    expect(state.config.printer).toMatchObject({ kind: 'windows', name: 'POS  80' });
  });

  test('the welcome after installing names the system, not the code that does', async () => {
    const html = await (await agent().handle(get('/settings?welcome'))).text();
    expect(html).toContain('Koshi webPrint is installed.');
    expect(html).not.toContain('${');
  });

  test('is shown when opened, and is nothing to a picture or a script another site points at it', async () => {
    const { handle } = agent();
    const as = (dest: string) => new Request(`${HOME}/settings`, { headers: { host: '127.0.0.1:17777', 'sec-fetch-dest': dest } });
    expect((await handle(as('document'))).status).toBe(200);
    for (const dest of ['image', 'script', 'iframe', 'empty']) expect((await handle(as(dest))).status).toBe(403);
  });

  test('a web app can ask for its site, and the person at the computer allows it', async () => {
    const { handle, state } = agent();
    const html = await (await handle(get(`/settings?site=${encodeURIComponent('https://greenwood.example.com/dashboard/fees')}`))).text();
    expect(html).toContain('Let this site print?');
    expect(html).toContain('value="https://greenwood.example.com"');
    expect(state.config.sites).toEqual([]);
    const after = await submit(handle, '/settings/sites', { action: 'add', site: 'https://greenwood.example.com' });
    expect(state.config.sites).toEqual(['https://greenwood.example.com']);
    expect(after).toContain('may now print on this computer');
    // Shown once.
    expect(await (await handle(get('/settings'))).text()).not.toContain('may now print on this computer');
  });

  test('another site cannot change anything, even by sending the same form', async () => {
    const { handle, state, saved } = agent();
    for (const request of [
      send('/settings/sites', { action: 'add', site: 'https://evil.example.net' }, 'https://evil.example.net', 'cross-site'),
      send('/settings/sites', { action: 'add', site: 'https://evil.example.net' }, null, null),
      send('/settings/sites', { action: 'add', site: 'https://evil.example.net' }, HOME, 'cross-site'),
      send('/settings/printer', { kind: 'network', host: '10.0.0.9' }, 'null', 'cross-site'),
    ]) {
      expect((await handle(request)).status).toBe(403);
    }
    expect(state.config.sites).toEqual([]);
    expect(saved).toEqual([]);
  });

  test('what is written into the page cannot become part of it', async () => {
    const { handle } = agent({ printer: { kind: 'windows', name: '<img src=x onerror=alert(1)>' } });
    const html = await (await handle(get(`/settings?site=${encodeURIComponent('https://a.example.com/"><script>')}`))).text();
    expect(html).not.toContain('<img src=x');
    expect(html).toContain('&#60;img src=x onerror=alert(1)&#62;');
    expect(html).not.toContain('<script>');
  });

  test('a site is removed', async () => {
    const { handle, state } = agent({ sites: ['https://greenwood.example.com', 'https://oakridge.example.com'] });
    await submit(handle, '/settings/sites', { action: 'remove', site: 'https://oakridge.example.com' });
    expect(state.config.sites).toEqual(['https://greenwood.example.com']);
  });

  test('something that is not a site address is refused with a reason', async () => {
    const { handle, state } = agent();
    expect(await submit(handle, '/settings/sites', { action: 'add', site: 'greenwood school' })).toContain('is not a site address');
    expect(await submit(handle, '/settings/sites', { action: 'add', site: 'https://*.com' })).toContain('would let the sites of many owners print');
    expect(state.config.sites).toEqual([]);
  });

  test('the printer is chosen: one on this computer, the default, or one on the network', async () => {
    const { handle, state } = agent();
    await submit(handle, '/settings/printer', { kind: 'windows', name: 'TVS RP3160' });
    expect(state.config.printer).toEqual({ kind: 'windows', name: 'TVS RP3160' });
    expect(state.printer.name).toBe('TVS RP3160');
    await submit(handle, '/settings/printer', { kind: 'windows', name: '' });
    expect(state.config.printer).toEqual({ kind: 'windows' });
    await submit(handle, '/settings/printer', { kind: 'network', host: '192.168.1.50:9101', columns: '32' });
    expect(state.config.printer).toEqual({ kind: 'network', host: '192.168.1.50', port: 9101, columns: 32, cut: false });
    expect(await submit(handle, '/settings/printer', { kind: 'network', host: 'not an address!' })).toContain('address on the network');
    expect(state.config.printer.kind).toBe('network');
  });

  test('documents print on the same printer, unless another is chosen for them', async () => {
    const { handle, state } = agent({ printer: { kind: 'windows', name: 'TVS RP3160' } });
    const page = await (await handle(get('/settings'))).text();
    expect(page).toContain('Printer for pages');
    expect(page).toContain('<option value="same" selected>The same printer as receipts (TVS RP3160)</option>');
    expect(state.pages.name).toBe('TVS RP3160');

    expect(await submit(handle, '/settings/pages', { pages: 'EPSON L130 Series' })).toContain('now print on EPSON L130 Series');
    expect(state.config.pages).toEqual({ kind: 'windows', name: 'EPSON L130 Series' });
    expect(state.pages.name).toBe('EPSON L130 Series');
    expect(state.printer.name).toBe('TVS RP3160');

    await submit(handle, '/settings/pages', { pages: '' });
    expect(state.config.pages).toEqual({ kind: 'windows' });
    await submit(handle, '/settings/pages', { pages: 'same' });
    expect(state.config.pages).toBeUndefined();
    expect(state.pages.name).toBe('TVS RP3160');
  });

  test('a receipt printer on the network sends documents to a printer on the computer', async () => {
    const { handle, state } = agent({ printer: { kind: 'network', host: '192.168.1.50' } });
    expect(state.pages.name).toBe('Default printer');
    const page = await (await handle(get('/settings'))).text();
    expect(page).not.toContain('value="same"');
    expect(page).toContain('<option value="" selected>The default printer (EPSON L130 Series)</option>');
  });

  test('a test page for documents goes to the printer for pages', async () => {
    const working = agent();
    expect(await submit(working.handle, '/settings/pages/test', {})).toContain('A test page went to Default printer');
    expect(working.documents[0]?.document.type).toBe('html');
    expect(working.printed).toHaveLength(0);
    const missing = agent({}, undefined, async () => {
      throw new PrintError('Printing a web page needs Microsoft Edge or Google Chrome on this computer.');
    });
    expect(await submit(missing.handle, '/settings/pages/test', {})).toContain('needs Microsoft Edge');
  });

  test('a test page goes to the printer, and a problem with it is shown', async () => {
    const working = agent();
    expect(await submit(working.handle, '/settings/test', {})).toContain('A test page went to Default printer');
    expect(working.printed[0]?.title).toBe('Test page');
    const jammed = agent({}, async () => {
      throw new PrintError('The printer at 10.0.0.9:9100 could not be reached.');
    });
    expect(await submit(jammed.handle, '/settings/test', {})).toContain('could not be reached');
  });

  test('a receipt printer on this computer is said to take ESC/POS, and a cash drawer is plugged in', async () => {
    const { handle, state, drawers } = agent();
    expect(await (await handle(get('/settings'))).text()).not.toContain('Open the cash drawer');
    await submit(handle, '/settings/printer', { kind: 'windows', name: 'TVS RP3160', escpos: 'on' });
    expect(state.config.printer).toEqual({ kind: 'windows', name: 'TVS RP3160', escpos: true });
    expect(state.printer.escpos).toBe(true);
    expect(state.printer.openDrawer).toBeNull();

    const page = await submit(handle, '/settings/printer', { kind: 'windows', name: 'TVS RP3160', escpos: 'on', drawer: 'on', pin: '5' });
    expect(state.config.printer).toEqual({ kind: 'windows', name: 'TVS RP3160', escpos: true, drawer: { pin: 5 } });
    expect(page).toContain('and open the cash drawer');
    expect(page).toContain('<option value="5" selected>Pin 5</option>');
    expect(await submit(handle, '/settings/drawer', {})).toContain('was told to open the cash drawer');
    expect(drawers).toEqual(['TVS RP3160']);

    await submit(handle, '/settings/printer', { kind: 'network', host: '192.168.1.50', columns: '48', cut: 'on', drawer: 'on', pin: '2' });
    expect(state.config.printer).toEqual({ kind: 'network', host: '192.168.1.50', port: 9100, columns: 48, cut: true, drawer: { pin: 2 } });
    await submit(handle, '/settings/printer', { kind: 'windows', name: 'EPSON L130 Series' });
    expect(state.config.printer).toEqual({ kind: 'windows', name: 'EPSON L130 Series' });
    expect(state.printer.escpos).toBe(false);
    expect(await (await handle(get('/settings'))).text()).not.toContain('Open the cash drawer');
  });

  test('a drawer that will not open says why', async () => {
    const { handle } = agent({ printer: { kind: 'network', host: '10.0.0.9', drawer: { pin: 2 } } }, undefined, undefined, {
      openDrawer: async () => {
        throw new PrintError('The printer at 10.0.0.9:9100 could not be reached.');
      },
    });
    expect(await submit(handle, '/settings/drawer', {})).toContain('could not be reached');
  });

  test('a label printer is chosen, with its language, and prints a test label in it', async () => {
    const { handle, state, raw } = agent();
    const empty = await (await handle(get('/settings'))).text();
    expect(empty).toContain('Printer for labels');
    expect(empty).toContain('None is set up.');
    expect(empty).not.toContain('Print a test label');

    expect(await submit(handle, '/settings/labels', { kind: 'windows', name: '', language: 'tspl' })).toContain('Choose the label printer');
    expect(state.config.labels).toBeUndefined();

    const page = await submit(handle, '/settings/labels', { kind: 'windows', name: 'TSC TE244', language: 'tspl' });
    expect(state.config.labels).toEqual({ kind: 'windows', name: 'TSC TE244', language: 'tspl' });
    expect(page).toContain('Labels now print on TSC TE244');
    expect(page).toContain('<option value="tspl" selected>TSPL (TSC, and most low-cost label printers)</option>');

    expect(await submit(handle, '/settings/labels/test', {})).toContain('A test label went to TSC TE244');
    expect(raw[0]!.on).toBe('TSC TE244');
    expect(raw[0]!.raw.language).toBe('tspl');
    expect(Buffer.from(raw[0]!.raw.bytes).toString('latin1')).toStartWith('CLS\r\n');

    await submit(handle, '/settings/labels', { kind: 'network', host: '192.168.1.60:6101', language: 'zpl' });
    expect(state.config.labels).toEqual({ kind: 'network', host: '192.168.1.60', port: 6101, language: 'zpl' });
    expect(await submit(handle, '/settings/labels', { kind: 'network', host: 'label printer', language: 'zpl' })).toContain('address on the network');

    await submit(handle, '/settings/labels', { kind: 'none', language: 'zpl' });
    expect(state.config.labels).toBeUndefined();
    expect(state.labels).toBeNull();
  });

  test('a label language with no test label says so', async () => {
    const { handle, raw } = agent({ labels: { kind: 'windows', name: 'Datamax', language: 'dpl' } });
    expect(await submit(handle, '/settings/labels/test', {})).toContain('There is no test label in DPL');
    expect(raw).toHaveLength(0);
  });

  test('shows how each printer is, and a problem stands out', async () => {
    const { handle } = agent({ printer: { kind: 'windows', name: 'TVS RP3160' }, pages: { kind: 'windows', name: 'EPSON L130 Series' } }, undefined, undefined, {
      conditions: { 'TVS RP3160': { ready: false, problems: ['paper-out'], message: 'TVS RP3160 is out of paper.' } },
    });
    const html = await (await handle(get('/settings'))).text();
    expect(html).toContain('<p class="state problem" role="status">TVS RP3160 is out of paper.</p>');
    expect(html).toContain('<p class="state ready" role="status">EPSON L130 Series is ready.</p>');
  });
});
