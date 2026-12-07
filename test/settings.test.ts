import { describe, expect, test } from 'bun:test';
import type { PrintedDocumentJob, PrintedJob } from '../src/protocol';
import { agentConfig, type AgentConfigInput } from '../src/config';
import { PrintError, pagePrinterFor, printerFor, type Printer } from '../src/printers';
import { createHandler } from '../src/server';
import { agentState } from '../src/state';

const HOME = 'http://127.0.0.1:17777';

/** Printers that keep what they are sent, and never print: this computer's default printer may be a real one. */
function agent(initial: AgentConfigInput = {}, print?: Printer['print'], printDocument?: Printer['printDocument']) {
  const printed: PrintedJob[] = [];
  const documents: PrintedDocumentJob[] = [];
  const saved: unknown[] = [];
  const state = agentState(
    agentConfig.parse(initial),
    (next) => {
      saved.push(next);
      return agentConfig.parse(next);
    },
    (config) => ({
      ...printerFor(config),
      print: async (job) => {
        if (print) await print(job);
        printed.push(job);
      },
      printDocument: async () => {
        throw new Error('not the printer for documents');
      },
    }),
    (config) => ({
      ...pagePrinterFor(config),
      print: async () => {
        throw new Error('not the printer for lines');
      },
      printDocument: async (job) => {
        if (printDocument) await printDocument(job, null);
        documents.push(job);
      },
    }),
  );
  const handle = createHandler({ state, version: '0.2.0', listPrinters: async () => [{ name: 'EPSON L130 Series', isDefault: true }, { name: 'TVS RP3160', isDefault: false }] });
  return { handle, state, printed, documents, saved };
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
    expect(html).toContain('<option>TVS RP3160</option>');
    expect(html).toContain('https://greenwood.example.com');
    expect(html).not.toContain('<script');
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
});
