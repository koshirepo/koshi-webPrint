/**
 * The agent's settings page, at `http://127.0.0.1:17777/settings`: which printer, and which sites
 * may print. The installer opens it, and so does the agent's entry in the Start menu. A web app opens it
 * with `?site=` to ask that its site may print, which the person at the computer allows here.
 *
 * Anyone can open the page, as anyone can open a link; nothing changes until the page itself is
 * used. A change is a form sent from this page alone: the browser names the sending page in
 * `Origin`, which another site cannot change. No other site can read the page, nor show it inside
 * its own, so none can make the person click on it unawares. The page runs no script.
 */
import { PRINTER_KIND_LABELS, documentJob, printJob, testPrintJob, type PrintedDocumentJob, type PrintedJob } from './protocol';
import { DEFAULT_COLUMNS, normalizeSite, type AgentConfig, type PagePrinterConfig, type PrinterConfig } from './config';
import { testPageHtml } from './documents';
import { PrintError, type WindowsPrinter } from './printers';
import type { AgentState } from './state';

export interface SettingsOptions {
  state: AgentState;
  version: string;
  log: (message: string) => void;
  listPrinters: () => Promise<WindowsPrinter[]>;
  /** Prints in turn with everything else the companion prints. */
  print: (job: PrintedJob) => Promise<void>;
  printDocument: (job: PrintedDocumentJob, origin: string | null) => Promise<void>;
}

/** A sent form, as the request reads it. */
type Form = Awaited<ReturnType<Request['formData']>>;

interface Notice {
  tone: 'ok' | 'error';
  text: string;
}

export const isSettingsPath = (path: string): boolean => path === '/' || path === '/settings' || path.startsWith('/settings/');

const PAGE_HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  // Not no-referrer: with it, Chromium sends this page's own forms with `Origin: null`, and
  // fromThisPage could not tell them from another site's.
  'Referrer-Policy': 'same-origin',
};

/** A change sent from this page, and not from any other site. */
function fromThisPage(request: Request): boolean {
  const origin = request.headers.get('origin');
  const site = request.headers.get('sec-fetch-site');
  return origin !== null && origin === `http://${request.headers.get('host')}` && (site === null || site === 'same-origin');
}

const escape = (text: string): string => text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

const PRINTER_CACHE_MS = 20_000;

export function settingsHandler({ state, version, log, listPrinters, print, printDocument }: SettingsOptions): (request: Request, url: URL) => Promise<Response> {
  // What the last change did, shown once on the page it comes back to.
  let flash: Notice | null = null;
  let printers: { at: number; list: Promise<WindowsPrinter[]> } | null = null;
  const knownPrinters = () => {
    if (!printers || Date.now() - printers.at > PRINTER_CACHE_MS) printers = { at: Date.now(), list: listPrinters().catch(() => []) };
    return printers.list;
  };
  const back = (notice: Notice, query = ''): Response => {
    flash = notice;
    return new Response(null, { status: 303, headers: { Location: `/settings${query}`, 'Cache-Control': 'no-store' } });
  };

  const changeSites = (form: Form): Response => {
    const action = form.get('action');
    const given = String(form.get('site') ?? '');
    const site = normalizeSite(given);
    if (!site) return back({ tone: 'error', text: `“${given}” is not a site address. Give it the way the browser shows it, such as https://app.example.com.` });
    if (action === 'remove') {
      state.update((config) => ({ ...config, sites: config.sites.filter((one) => one !== site) }));
      log(`settings: ${site} may no longer print`);
      return back({ tone: 'ok', text: `${site} may no longer print on this computer.` });
    }
    state.update((config) => ({ ...config, sites: [...new Set([...config.sites, site])] }));
    log(`settings: ${site} may print`);
    return back({ tone: 'ok', text: `${site} may now print on this computer. Go back to it: it finds Print Companion by itself, or choose Check again there.` });
  };

  const changePrinter = (form: Form): Response => {
    const kind = form.get('kind');
    let printer: PrinterConfig;
    if (kind === 'windows') {
      const name = String(form.get('name') ?? '').trim();
      printer = name ? { kind: 'windows', name } : { kind: 'windows' };
    } else if (kind === 'network') {
      const address = String(form.get('host') ?? '').trim();
      const [host = '', port] = address.split(':');
      if (!/^[A-Za-z0-9.-]+$/.test(host) || (port !== undefined && !/^\d{1,5}$/.test(port))) return back({ tone: 'error', text: 'Give the receipt printer’s address on the network, such as 192.168.1.50, as printed on its settings slip.' });
      printer = { kind: 'network', host, port: port ? Number(port) : 9100, columns: Number(form.get('columns')) === 32 ? 32 : DEFAULT_COLUMNS, cut: form.has('cut') };
    } else if (kind === 'folder' && state.config.printer.kind === 'folder') {
      printer = { ...state.config.printer, path: String(form.get('path') ?? '').trim() || state.config.printer.path };
    } else return back({ tone: 'error', text: 'Choose a printer.' });
    try {
      state.update((config) => ({ ...config, printer }));
    } catch {
      return back({ tone: 'error', text: 'That printer cannot be used. Check what was entered.' });
    }
    log(`settings: prints on ${state.printer.name}`);
    return back({ tone: 'ok', text: `Receipts now print on ${state.printer.name}. Print a test page to check it.` });
  };

  const changePages = (form: Form): Response => {
    const choice = String(form.get('pages') ?? '');
    const current = state.config.pages;
    let pages: PagePrinterConfig | undefined;
    if (choice === 'same') pages = undefined;
    else if (choice === 'folder' && current?.kind === 'folder') pages = current;
    else if (choice === 'folder' && state.config.printer.kind === 'folder') pages = { kind: 'folder', path: state.config.printer.path };
    else pages = choice ? { kind: 'windows', name: choice } : { kind: 'windows' };
    state.update((config) => ({ ...config, pages }));
    log(`settings: documents print on ${state.pages.name}`);
    return back({ tone: 'ok', text: `PDFs and other documents now print on ${state.pages.name}. Print a test page to check it.` });
  };

  const failed = (error: unknown) => back({ tone: 'error', text: error instanceof PrintError ? error.message : 'The test page could not be printed.' });

  const testPage = async (): Promise<Response> => {
    try {
      await print(printJob.parse(testPrintJob(new Date().toLocaleString())));
      return back({ tone: 'ok', text: `A test page went to ${state.printer.name}. If nothing came out, check that the printer is on and has paper.` });
    } catch (error) {
      return failed(error);
    }
  };

  const testDocument = async (): Promise<Response> => {
    try {
      await printDocument(documentJob.parse({ title: 'Test page', document: { type: 'html', html: testPageHtml(state.pages.name, new Date().toLocaleString()) } }), null);
      return back({ tone: 'ok', text: `A test page went to ${state.pages.name}. If nothing came out, check that the printer is on and has paper.` });
    } catch (error) {
      return failed(error);
    }
  };

  return async (request, url) => {
    if (url.pathname === '/' || (request.method === 'GET' && url.pathname !== '/settings')) {
      return new Response(null, { status: 303, headers: { Location: '/settings' } });
    }
    if (request.method === 'GET') {
      const notice = flash;
      flash = null;
      const asked = normalizeSite(url.searchParams.get('site') ?? '');
      const html = renderSettings({ config: state.config, printerName: state.printer.name, pagesName: state.pages.name, printers: await knownPrinters(), notice, asked, welcome: url.searchParams.has('welcome'), version });
      return new Response(html, { headers: PAGE_HEADERS });
    }
    if (request.method !== 'POST') return new Response('Method not allowed', { status: 405 });
    if (!fromThisPage(request)) {
      log(`refused a settings change from ${request.headers.get('origin') ?? 'a request without a site'}`);
      return new Response('Forbidden', { status: 403 });
    }
    const form = await request.formData().catch(() => null);
    if (!form) return back({ tone: 'error', text: 'The form could not be read. Try again.' });
    if (url.pathname === '/settings/sites') return changeSites(form);
    if (url.pathname === '/settings/printer') return changePrinter(form);
    if (url.pathname === '/settings/test') return testPage();
    if (url.pathname === '/settings/pages') return changePages(form);
    if (url.pathname === '/settings/pages/test') return testDocument();
    return new Response('Not found', { status: 404 });
  };
}

/* ----------------------------------- page ----------------------------------- */

export interface SettingsView {
  config: AgentConfig;
  printerName: string;
  /** Where documents print. */
  pagesName: string;
  printers: WindowsPrinter[];
  notice: Notice | null;
  /** A site that asks to print, from `?site=`. */
  asked: string | null;
  welcome: boolean;
  version: string;
}

const STYLE = `
:root { color-scheme: light dark; --fg: #1d232a; --muted: #5d6874; --line: #d9dee3; --bg: #f6f7f9; --card: #fff; --brand: #0f6b5c; --ok: #e5f4ef; --error: #fbe9e7; }
@media (prefers-color-scheme: dark) { :root { --fg: #e8ecef; --muted: #9aa6b1; --line: #33404a; --bg: #12171b; --card: #1a2126; --brand: #4cc2a6; --ok: #173a31; --error: #4a2420; } }
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--fg); font: 15px/1.5 "Segoe UI", system-ui, sans-serif; }
main { max-width: 680px; margin: 0 auto; padding: 32px 20px 48px; }
h1 { font-size: 22px; margin: 0; } h2 { font-size: 16px; margin: 0 0 12px; }
.muted { color: var(--muted); font-size: 13px; }
section, .note { background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 18px 20px; margin-top: 16px; overflow-wrap: anywhere; }
a { color: var(--brand); }
.note.ok { background: var(--ok); } .note.error { background: var(--error); }
.ask { border: 2px solid var(--brand); }
.choice { display: flex; gap: 10px; align-items: flex-start; margin-top: 12px; cursor: pointer; }
.choice span span { display: block; }
.sub { margin: 8px 0 0 28px; display: grid; gap: 10px; }
label.field { display: grid; gap: 4px; font-size: 13px; }
input[type=text], select { font: inherit; padding: 7px 9px; border: 1px solid var(--line); border-radius: 6px; background: var(--card); color: var(--fg); width: 100%; }
button { font: inherit; padding: 7px 14px; border-radius: 6px; border: 1px solid var(--line); background: var(--card); color: var(--fg); cursor: pointer; }
button.primary { background: var(--brand); border-color: var(--brand); color: #fff; }
button.link { border: 0; background: none; color: var(--brand); padding: 0; text-decoration: underline; }
.actions { display: flex; gap: 10px; align-items: center; margin-top: 16px; flex-wrap: wrap; }
.row { display: flex; gap: 8px; margin-top: 12px; } .row input { flex: 1; }
ul.sites { list-style: none; margin: 0; padding: 0; }
ul.sites li { display: flex; justify-content: space-between; gap: 12px; padding: 8px 0; border-bottom: 1px solid var(--line); overflow-wrap: anywhere; }
footer { margin-top: 20px; }
.sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }
`;

const checked = (on: boolean) => (on ? ' checked' : '');
const selected = (on: boolean) => (on ? ' selected' : '');

function printerSection(view: SettingsView): string {
  const current = view.config.printer;
  const windowsName = current.kind === 'windows' ? (current.name ?? '') : '';
  const network = current.kind === 'network' ? current : null;
  const standard = view.printers.find((printer) => printer.isDefault)?.name;
  const names = view.printers.map((printer) => printer.name);
  // A printer chosen earlier stays in the list, even while Windows does not show it.
  if (windowsName && !names.includes(windowsName)) names.unshift(windowsName);
  const options = [`<option value=""${selected(!windowsName)}>The default printer${standard ? ` (${escape(standard)})` : ''}</option>`, ...names.map((name) => `<option${selected(name === windowsName)}>${escape(name)}</option>`)].join('');
  const folder =
    current.kind === 'folder'
      ? `<label class="choice"><input type="radio" name="kind" value="folder" checked> <span><strong>${PRINTER_KIND_LABELS.folder}</strong><span class="muted">Each job is saved as a text file, for trying Print Companion out.</span></span></label>
      <div class="sub"><label class="field">Folder <input type="text" name="path" value="${escape(current.path)}"></label></div>`
      : '';
  return `<section>
  <h2>Printer for receipts</h2>
  <p class="muted">Receipts, slips and tickets print on <strong>${escape(view.printerName)}</strong>.</p>
  <form method="post" action="/settings/printer">
    <label class="choice"><input type="radio" name="kind" value="windows"${checked(current.kind === 'windows')}> <span><strong>A printer on this computer</strong><span class="muted">A page printer (A4, A5), or a receipt printer that has a Windows driver.</span></span></label>
    <div class="sub"><label class="field">Printer <select name="name">${options}</select></label></div>
    <label class="choice"><input type="radio" name="kind" value="network"${checked(current.kind === 'network')}> <span><strong>A receipt printer on the network</strong><span class="muted">An ESC/POS receipt printer (Epson, TVS, Xprinter and most others) with its own address.</span></span></label>
    <div class="sub">
      <label class="field">Address <input type="text" name="host" placeholder="192.168.1.50" value="${escape(network ? `${network.host}${network.port === 9100 ? '' : `:${network.port}`}` : '')}"></label>
      <label class="field">Paper <select name="columns"><option value="48"${selected(network?.columns !== 32)}>80 mm</option><option value="32"${selected(network?.columns === 32)}>58 mm</option></select></label>
      <label class="choice"><input type="checkbox" name="cut"${checked(network ? network.cut : true)}> <span>Cut the paper after each receipt</span></label>
    </div>
    ${folder}
    <div class="actions"><button class="primary">Save printer</button></div>
  </form>
  <form method="post" action="/settings/test" class="actions"><button>Print a test page</button></form>
</section>`;
}

function pagesSection(view: SettingsView): string {
  const { printer, pages } = view.config;
  const same = printer.kind !== 'network';
  const folder = pages?.kind === 'folder' ? pages.path : printer.kind === 'folder' ? printer.path : null;
  const current = pages === undefined && same ? 'same' : pages?.kind === 'folder' || (pages === undefined && printer.kind === 'folder') ? 'folder' : pages?.kind === 'windows' ? (pages.name ?? '') : '';
  const standard = view.printers.find((one) => one.isDefault)?.name;
  const names = view.printers.map((one) => one.name);
  if (current && current !== 'same' && current !== 'folder' && !names.includes(current)) names.unshift(current);
  const option = (value: string, label: string) => `<option value="${escape(value)}"${selected(value === current)}>${escape(label)}</option>`;
  const options = [
    same ? option('same', `The same printer as receipts (${view.printerName})`) : '',
    option('', `The default printer${standard ? ` (${standard})` : ''}`),
    ...names.map((name) => option(name, name)),
    folder ? option('folder', `Saved to a folder: ${folder}`) : '',
  ].join('');
  return `<section>
  <h2>Printer for pages</h2>
  <p class="muted">PDFs, pictures and web pages, such as certificates, reports and letters, print on <strong>${escape(view.pagesName)}</strong>.</p>
  <form method="post" action="/settings/pages">
    <label class="field">Printer <select name="pages">${options}</select></label>
    <div class="actions"><button class="primary">Save printer</button></div>
  </form>
  <form method="post" action="/settings/pages/test" class="actions"><button>Print a test page</button></form>
</section>`;
}

function sitesSection(view: SettingsView): string {
  const { sites } = view.config;
  const list =
    sites.length === 0
      ? '<p class="muted">None yet. A web app asks for itself: open it on this computer and choose Connect where it offers Print Companion. Or add its address here.</p>'
      : `<ul class="sites">${sites
          .map(
            (site) =>
              `<li><span>${escape(site)}</span><form method="post" action="/settings/sites"><input type="hidden" name="action" value="remove"><input type="hidden" name="site" value="${escape(site)}"><button class="link">Remove</button></form></li>`,
          )
          .join('')}</ul>`;
  return `<section>
  <h2>Sites that may print</h2>
  ${list}
  <form method="post" action="/settings/sites" class="row"><input type="hidden" name="action" value="add"><label class="sr" for="site">Site address</label><input type="text" id="site" name="site" placeholder="https://app.example.com" required><button>Add</button></form>
</section>`;
}

export function renderSettings(view: SettingsView): string {
  const ask =
    view.asked && !view.config.sites.includes(view.asked)
      ? `<section class="ask">
  <h2>Let this site print?</h2>
  <p><strong>${escape(view.asked)}</strong> asks to print on this computer’s printer. Allow it only if you use this site and trust it.</p>
  <form method="post" action="/settings/sites" class="actions"><input type="hidden" name="action" value="add"><input type="hidden" name="site" value="${escape(view.asked)}"><button class="primary">Allow</button><a href="/settings">Not now</a></form>
</section>`
      : view.asked
        ? `<div class="note ok" role="status">${escape(view.asked)} may print on this computer already.</div>`
        : '';
  const welcome = view.welcome
    ? '<div class="note ok" role="status">Print Companion is installed. It runs in the background and starts when you sign in to Windows. Choose the printer below, then connect the web apps that print through it.</div>'
    : '';
  const notice = view.notice ? `<div class="note ${view.notice.tone}" role="${view.notice.tone === 'error' ? 'alert' : 'status'}">${escape(view.notice.text)}</div>` : '';
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Print Companion</title><style>${STYLE}</style></head>
<body><main>
<header><h1>Print Companion</h1><p class="muted">Prints from web apps on this computer, with no print dialog. Version ${escape(view.version)}, running.</p></header>
${welcome}${notice}${ask}
${printerSection(view)}
${pagesSection(view)}
${sitesSection(view)}
<footer class="muted">To remove it, open Windows Settings, then Apps, and uninstall Print Companion.</footer>
</main></body>
</html>`;
}
