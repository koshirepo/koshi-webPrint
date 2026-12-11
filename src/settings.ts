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
import { LABEL_LANGUAGES, LANGUAGE_NAMES, PRINTER_KIND_LABELS, documentJob, printJob, testPrintJob, type LabelLanguage, type PrintedDocumentJob, type PrintedJob, type PrintedRawJob, type PrinterCondition } from './protocol';
import { DEFAULT_COLUMNS, normalizeSite, wildcardTooWide, type AgentConfig, type DrawerConfig, type LabelPrinterConfig, type PagePrinterConfig, type PrinterConfig } from './config';
import { testPageHtml } from './documents';
import { PrintError, type Printer, type SystemPrinter } from './printers';
import { testLabelJob } from './raw';
import type { AgentState } from './state';
import { removalHint } from './install';
import { LOCAL_KIND, OS_NAME, PLATFORM } from './platform';
import logo from '../assets/logo.svg' with { type: 'text' };

/** The logo as the browser's tab shows it. */
const FAVICON = `data:image/svg+xml,${encodeURIComponent(logo.trim())}`;

export interface SettingsOptions {
  state: AgentState;
  version: string;
  log: (message: string) => void;
  listPrinters: () => Promise<SystemPrinter[]>;
  /** Prints in turn with everything else Koshi webPrint prints. */
  print: (job: PrintedJob) => Promise<void>;
  printDocument: (job: PrintedDocumentJob, origin: string | null) => Promise<void>;
  printRaw: (job: PrintedRawJob, printer: Printer) => Promise<void>;
  openDrawer: () => Promise<void>;
  /** How a printer is: ready, out of paper, offline. */
  conditionOf: (printer: Printer) => Promise<PrinterCondition>;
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
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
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
/** How long the page waits to say how a printer is, before it shows without. */
const CONDITION_WAIT_MS = 4000;

/** A receipt printer's or a label printer's address on the network, `host` or `host:port`; null if it is not one. */
function networkAddress(text: string): { host: string; port: number } | null {
  const [host = '', port] = text.trim().split(':');
  if (!/^[A-Za-z0-9.-]+$/.test(host) || (port !== undefined && !/^\d{1,5}$/.test(port))) return null;
  return { host, port: port ? Number(port) : 9100 };
}

/** The cash drawer the form says is plugged in, if it does. */
const drawerOf = (form: Form): DrawerConfig | undefined => (form.has('drawer') ? { pin: form.get('pin') === '5' ? 5 : 2 } : undefined);

export function settingsHandler({ state, version, log, listPrinters, print, printDocument, printRaw, openDrawer, conditionOf }: SettingsOptions): (request: Request, url: URL) => Promise<Response> {
  // What the last change did, shown once on the page it comes back to.
  let flash: Notice | null = null;
  let printers: { at: number; list: Promise<SystemPrinter[]> } | null = null;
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
    if (!site && wildcardTooWide(given)) {
      return back({ tone: 'error', text: `“${given}” would let the sites of many owners print, not one app’s. Give the app’s own address, such as https://*.app.example.com or https://app.example.com.` });
    }
    if (!site) return back({ tone: 'error', text: `“${given}” is not a site address. Give it the way the browser shows it, such as https://app.example.com.` });
    if (action === 'remove') {
      state.update((config) => ({ ...config, sites: config.sites.filter((one) => one !== site) }));
      log(`settings: ${site} may no longer print`);
      return back({ tone: 'ok', text: `${site} may no longer print on this computer.` });
    }
    state.update((config) => ({ ...config, sites: [...new Set([...config.sites, site])] }));
    log(`settings: ${site} may print`);
    return back({ tone: 'ok', text: `${site} may now print on this computer. Go back to it: it finds Koshi webPrint by itself, or choose Check again there.` });
  };

  const changePrinter = (form: Form): Response => {
    const kind = form.get('kind');
    const drawer = drawerOf(form);
    let printer: PrinterConfig;
    if (kind === 'windows' || kind === 'cups') {
      const name = String(form.get('name') ?? '').trim();
      // Through CUPS, receipts go to an ESC/POS printer as ESC/POS, so the paper's width counts.
      const columns = LOCAL_KIND === 'cups' && form.has('escpos') && Number(form.get('local-columns')) === 32 ? { columns: 32 } : {};
      printer = { kind: LOCAL_KIND, ...(name ? { name } : {}), ...(form.has('escpos') ? { escpos: true } : {}), ...columns, ...(drawer ? { drawer } : {}) };
    } else if (kind === 'network') {
      const address = networkAddress(String(form.get('host') ?? ''));
      if (!address) return back({ tone: 'error', text: 'Give the receipt printer’s address on the network, such as 192.168.1.50, as printed on its settings slip.' });
      printer = { kind: 'network', ...address, columns: Number(form.get('columns')) === 32 ? 32 : DEFAULT_COLUMNS, cut: form.has('cut'), ...(drawer ? { drawer } : {}) };
    } else if (kind === 'folder' && state.config.printer.kind === 'folder') {
      const { drawer: _, ...current } = state.config.printer;
      printer = { ...current, path: String(form.get('path') ?? '').trim() || current.path, ...(drawer ? { drawer } : {}) };
    } else return back({ tone: 'error', text: 'Choose a printer.' });
    try {
      state.update((config) => ({ ...config, printer }));
    } catch {
      return back({ tone: 'error', text: 'That printer cannot be used. Check what was entered.' });
    }
    log(`settings: prints on ${state.printer.name}${drawer ? `, with a cash drawer on pin ${drawer.pin}` : ''}`);
    return back({ tone: 'ok', text: `Receipts now print on ${state.printer.name}. Print a test page to check it${drawer ? ', and open the cash drawer' : ''}.` });
  };

  const changeLabels = (form: Form): Response => {
    const kind = form.get('kind');
    const asked = String(form.get('language') ?? '');
    const language: LabelLanguage = (LABEL_LANGUAGES as readonly string[]).includes(asked) ? (asked as LabelLanguage) : 'zpl';
    let labels: LabelPrinterConfig | undefined;
    if (kind === 'none') labels = undefined;
    else if (kind === 'windows' || kind === 'cups') {
      const name = String(form.get('name') ?? '').trim();
      if (!name) return back({ tone: 'error', text: 'Choose the label printer from the list.' });
      labels = { kind: LOCAL_KIND, name, language };
    } else if (kind === 'network') {
      const address = networkAddress(String(form.get('host') ?? ''));
      if (!address) return back({ tone: 'error', text: 'Give the label printer’s address on the network, such as 192.168.1.60, as printed on its settings label.' });
      labels = { kind: 'network', ...address, language };
    } else if (kind === 'folder' && state.config.labels?.kind === 'folder') labels = { ...state.config.labels, language };
    else return back({ tone: 'error', text: 'Choose a label printer, or none.' });
    try {
      state.update((config) => ({ ...config, labels }));
    } catch {
      return back({ tone: 'error', text: 'That label printer cannot be used. Check what was entered.' });
    }
    if (!state.labels) {
      log('settings: no printer for labels');
      return back({ tone: 'ok', text: 'No printer for labels is set up now. Apps that print labels will be told so.' });
    }
    log(`settings: labels print on ${state.labels.name}, in ${language}`);
    return back({ tone: 'ok', text: `Labels now print on ${state.labels.name}. Print a test label to check it.` });
  };

  const changePages = (form: Form): Response => {
    const choice = String(form.get('pages') ?? '');
    const current = state.config.pages;
    let pages: PagePrinterConfig | undefined;
    if (choice === 'same') pages = undefined;
    else if (choice === 'folder' && current?.kind === 'folder') pages = current;
    else if (choice === 'folder' && state.config.printer.kind === 'folder') pages = { kind: 'folder', path: state.config.printer.path };
    else pages = choice ? { kind: LOCAL_KIND, name: choice } : { kind: LOCAL_KIND };
    state.update((config) => ({ ...config, pages }));
    log(`settings: documents print on ${state.pages.name}`);
    return back({ tone: 'ok', text: `PDFs and other documents now print on ${state.pages.name}. Print a test page to check it.` });
  };

  const failed = (error: unknown, what = 'The test page could not be printed.') => back({ tone: 'error', text: error instanceof PrintError ? error.message : what });

  const testLabel = async (): Promise<Response> => {
    const labels = state.labels;
    if (!labels) return back({ tone: 'error', text: 'Choose a printer for labels first.' });
    const language = labels.language ?? 'zpl';
    const job = testLabelJob(language, new Date().toLocaleString());
    if (!job) return back({ tone: 'error', text: `There is no test label in ${LANGUAGE_NAMES[language]}. Print a label from the app to check the printer.` });
    try {
      await printRaw(job, labels);
      return back({ tone: 'ok', text: `A test label went to ${labels.name}. If nothing came out, or only letters and signs, check its language: the printer may take another.` });
    } catch (error) {
      return failed(error, 'The test label could not be printed.');
    }
  };

  const testDrawer = async (): Promise<Response> => {
    try {
      await openDrawer();
      return back({ tone: 'ok', text: `${state.printer.name} was told to open the cash drawer. If it stayed shut, check that its cable is in the printer’s drawer socket, or choose the other connector.` });
    } catch (error) {
      return failed(error, 'The cash drawer could not be opened.');
    }
  };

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
      // The page someone opens, and nothing else: a picture or a script another site points here
      // gets nothing, so no site can keep this computer asking its printers how they are.
      const dest = request.headers.get('sec-fetch-dest');
      if (dest !== null && dest !== 'document') return new Response('Forbidden', { status: 403, headers: { 'Cache-Control': 'no-store' } });
      const notice = flash;
      flash = null;
      const asked = normalizeSite(url.searchParams.get('site') ?? '');
      const [printers, conditions] = await Promise.all([knownPrinters(), currentConditions()]);
      const html = renderSettings({
        config: state.config,
        printerName: state.printer.name,
        pagesName: state.pages.name,
        labelsName: state.labels?.name ?? null,
        conditions,
        printers,
        notice,
        asked,
        welcome: url.searchParams.has('welcome'),
        version,
      });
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
    if (url.pathname === '/settings/labels') return changeLabels(form);
    if (url.pathname === '/settings/labels/test') return testLabel();
    if (url.pathname === '/settings/drawer') return testDrawer();
    return new Response('Not found', { status: 404 });
  };

  /** How each printer set up is, asked once for a printer set up for two kinds; none for one that is slow to say. */
  async function currentConditions(): Promise<SettingsView['conditions']> {
    const asked = new Map<string, Promise<PrinterCondition | null>>();
    const of = (printer: Printer | null) => {
      if (!printer) return Promise.resolve(null);
      const key = `${printer.kind}:${printer.name}`;
      let condition = asked.get(key);
      if (!condition) {
        condition = Promise.race([conditionOf(printer).catch(() => null), Bun.sleep(CONDITION_WAIT_MS).then(() => null)]);
        asked.set(key, condition);
      }
      return condition;
    };
    const [printer, pages, labels] = await Promise.all([of(state.printer), of(state.pages), of(state.labels)]);
    return { printer, pages, labels };
  }
}

/* ----------------------------------- page ----------------------------------- */

export interface SettingsView {
  config: AgentConfig;
  printerName: string;
  /** Where documents print. */
  pagesName: string;
  /** Where label printers' commands print; null when none is set up. */
  labelsName: string | null;
  /** How each printer is, where it said in time. */
  conditions: { printer: PrinterCondition | null; pages: PrinterCondition | null; labels: PrinterCondition | null };
  printers: SystemPrinter[];
  notice: Notice | null;
  /** A site that asks to print, from `?site=`. */
  asked: string | null;
  welcome: boolean;
  version: string;
}

const STYLE = `
:root { color-scheme: light dark; --fg: #1d232a; --muted: #5d6874; --line: #d9dee3; --bg: #f6f7f9; --card: #fff; --brand: #0f6b5c; --ok: #e5f4ef; --error: #fbe9e7; --problem: #b3261e; }
@media (prefers-color-scheme: dark) { :root { --fg: #e8ecef; --muted: #9aa6b1; --line: #33404a; --bg: #12171b; --card: #1a2126; --brand: #4cc2a6; --ok: #173a31; --error: #4a2420; --problem: #ff8a80; } }
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--fg); font: 15px/1.5 "Segoe UI", system-ui, sans-serif; }
main { max-width: 680px; margin: 0 auto; padding: 32px 20px 48px; }
h1 { font-size: 22px; margin: 0; } h2 { font-size: 16px; margin: 0 0 12px; }
.brand { display: flex; align-items: center; gap: 12px; margin-bottom: 4px; } .brand svg { width: 44px; height: 44px; flex: none; }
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
.extra { margin-top: 16px; padding-top: 4px; border-top: 1px solid var(--line); }
.state { margin: 6px 0 0; font-size: 13px; display: flex; gap: 8px; align-items: baseline; }
.state::before { content: ""; flex: none; width: 8px; height: 8px; border-radius: 50%; background: var(--muted); }
.state.ready::before { background: var(--brand); }
.state.problem { color: var(--problem); font-weight: 600; } .state.problem::before { background: var(--problem); }
`;

const checked = (on: boolean) => (on ? ' checked' : '');
const selected = (on: boolean) => (on ? ' selected' : '');

/** One line on how a printer is, beside a dot: ready, a problem, or not known. */
function conditionLine(condition: PrinterCondition | null): string {
  if (!condition) return '';
  const tone = condition.ready === true ? 'ready' : condition.ready === false ? 'problem' : 'unknown';
  return `<p class="state ${tone}" role="status">${escape(condition.message)}</p>`;
}

function printerSection(view: SettingsView): string {
  const current = view.config.printer;
  const local = current.kind === 'windows' || current.kind === 'cups' ? current : null;
  const windowsName = local?.name ?? '';
  const network = current.kind === 'network' ? current : null;
  const standard = view.printers.find((printer) => printer.isDefault)?.name;
  const names = view.printers.map((printer) => printer.name);
  // A printer chosen earlier stays in the list, even while the computer does not list it.
  if (windowsName && !names.includes(windowsName)) names.unshift(windowsName);
  // Each name in `value` too: the text of an option is sent with its spaces run together.
  const options = [`<option value=""${selected(!windowsName)}>The default printer${standard ? ` (${escape(standard)})` : ''}</option>`, ...names.map((name) => `<option value="${escape(name)}"${selected(name === windowsName)}>${escape(name)}</option>`)].join('');
  const folder =
    current.kind === 'folder'
      ? `<label class="choice"><input type="radio" name="kind" value="folder" checked> <span><strong>${PRINTER_KIND_LABELS.folder}</strong><span class="muted">Each job is saved as a file, for trying Koshi webPrint out.</span></span></label>
      <div class="sub"><label class="field">Folder <input type="text" name="path" value="${escape(current.path)}"></label></div>`
      : '';
  const drawer = current.drawer;
  return `<section>
  <h2>Printer for receipts</h2>
  <p class="muted">Receipts, slips and tickets print on <strong>${escape(view.printerName)}</strong>.</p>
  ${conditionLine(view.conditions.printer)}
  <form method="post" action="/settings/printer">
    <label class="choice"><input type="radio" name="kind" value="${LOCAL_KIND}"${checked(local !== null)}> <span><strong>A printer on this computer</strong><span class="muted">${PLATFORM === 'windows' ? 'A page printer (A4, A5), or a receipt printer that has a Windows driver.' : `A page printer (A4, A5), or a receipt printer, as set up in ${OS_NAME}’s printer settings.`}</span></span></label>
    <div class="sub">
      <label class="field">Printer <select name="name">${options}</select></label>
      <label class="choice"><input type="checkbox" name="escpos"${checked(Boolean(local?.escpos))}> <span>It takes ESC/POS commands<span class="muted">Tick this for a receipt printer (Epson, TVS, Xprinter and most others), so apps that send their own receipt commands can print on it. Never for a page printer.</span></span></label>
      ${PLATFORM === 'windows' ? '' : `<label class="field">Its paper <select name="local-columns"><option value="48"${selected(local?.columns !== 32)}>80 mm</option><option value="32"${selected(local?.columns === 32)}>58 mm</option></select></label>`}
    </div>
    <label class="choice"><input type="radio" name="kind" value="network"${checked(current.kind === 'network')}> <span><strong>A receipt printer on the network</strong><span class="muted">An ESC/POS receipt printer (Epson, TVS, Xprinter and most others) with its own address.</span></span></label>
    <div class="sub">
      <label class="field">Address <input type="text" name="host" placeholder="192.168.1.50" value="${escape(network ? `${network.host}${network.port === 9100 ? '' : `:${network.port}`}` : '')}"></label>
      <label class="field">Paper <select name="columns"><option value="48"${selected(network?.columns !== 32)}>80 mm</option><option value="32"${selected(network?.columns === 32)}>58 mm</option></select></label>
      <label class="choice"><input type="checkbox" name="cut"${checked(network ? network.cut : true)}> <span>Cut the paper after each receipt</span></label>
    </div>
    ${folder}
    <div class="extra">
      <label class="choice"><input type="checkbox" name="drawer"${checked(Boolean(drawer))}> <span><strong>A cash drawer is plugged into the receipt printer</strong><span class="muted">Apps can then open it, such as when a payment is taken in cash.</span></span></label>
      <div class="sub"><label class="field">Its connector <select name="pin"><option value="2"${selected(drawer?.pin !== 5)}>Pin 2 (most drawers)</option><option value="5"${selected(drawer?.pin === 5)}>Pin 5</option></select></label></div>
    </div>
    <div class="actions"><button class="primary">Save printer</button></div>
  </form>
  <div class="actions">
    <form method="post" action="/settings/test"><button>Print a test page</button></form>
    ${drawer ? '<form method="post" action="/settings/drawer"><button>Open the cash drawer</button></form>' : ''}
  </div>
</section>`;
}

function labelsSection(view: SettingsView): string {
  const current = view.config.labels;
  const windowsName = current?.kind === 'windows' || current?.kind === 'cups' ? current.name : '';
  const network = current?.kind === 'network' ? current : null;
  const names = view.printers.map((printer) => printer.name);
  if (windowsName && !names.includes(windowsName)) names.unshift(windowsName);
  const options = [`<option value=""${selected(!windowsName)}>Choose the label printer</option>`, ...names.map((name) => `<option value="${escape(name)}"${selected(name === windowsName)}>${escape(name)}</option>`)].join('');
  const language = current?.language ?? 'zpl';
  const languages = LABEL_LANGUAGES.map((one) => `<option value="${one}"${selected(one === language)}>${escape(LANGUAGE_NAMES[one])}</option>`).join('');
  const folder =
    current?.kind === 'folder'
      ? `<label class="choice"><input type="radio" name="kind" value="folder" checked> <span><strong>${PRINTER_KIND_LABELS.folder}</strong><span class="muted">Each label is saved as a file in ${escape(current.path)}.</span></span></label>`
      : '';
  return `<section>
  <h2>Printer for labels</h2>
  <p class="muted">Label printers print what apps send in the printer’s own language: price tags, barcodes, shipping labels. ${view.labelsName ? `Labels print on <strong>${escape(view.labelsName)}</strong>.` : 'None is set up.'}</p>
  ${conditionLine(view.conditions.labels)}
  <form method="post" action="/settings/labels">
    <label class="choice"><input type="radio" name="kind" value="none"${checked(!current)}> <span><strong>None</strong></span></label>
    <label class="choice"><input type="radio" name="kind" value="${LOCAL_KIND}"${checked(Boolean(windowsName))}> <span><strong>A printer on this computer</strong><span class="muted">${PLATFORM === 'windows' ? 'A label printer installed in Windows with its maker’s driver.' : `A label printer set up in ${OS_NAME}’s printer settings, with its maker’s driver or none.`}</span></span></label>
    <div class="sub"><label class="field">Printer <select name="name">${options}</select></label></div>
    <label class="choice"><input type="radio" name="kind" value="network"${checked(current?.kind === 'network')}> <span><strong>A label printer on the network</strong><span class="muted">One with its own address, which takes commands on port 9100.</span></span></label>
    <div class="sub"><label class="field">Address <input type="text" name="host" placeholder="192.168.1.60" value="${escape(network ? `${network.host}${network.port === 9100 ? '' : `:${network.port}`}` : '')}"></label></div>
    ${folder}
    <div class="extra"><label class="field">Its language <select name="language">${languages}</select></label></div>
    <div class="actions"><button class="primary">Save printer</button></div>
  </form>
  ${current ? '<form method="post" action="/settings/labels/test" class="actions"><button>Print a test label</button></form>' : ''}
</section>`;
}

function pagesSection(view: SettingsView): string {
  const { printer, pages } = view.config;
  const same = printer.kind !== 'network';
  const folder = pages?.kind === 'folder' ? pages.path : printer.kind === 'folder' ? printer.path : null;
  const current = pages === undefined && same ? 'same' : pages?.kind === 'folder' || (pages === undefined && printer.kind === 'folder') ? 'folder' : pages?.kind === 'windows' || pages?.kind === 'cups' ? (pages.name ?? '') : '';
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
  ${conditionLine(view.conditions.pages)}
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
      ? '<p class="muted">None yet. A web app asks for itself: open it on this computer and choose Connect where it offers Koshi webPrint. Or add its address here.</p>'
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
    ? `<div class="note ok" role="status">Koshi webPrint is installed. It runs in the background and starts when you sign in to ${OS_NAME}. Choose the printer below, then connect the web apps that print through it.</div>`
    : '';
  const notice = view.notice ? `<div class="note ${view.notice.tone}" role="${view.notice.tone === 'error' ? 'alert' : 'status'}">${escape(view.notice.text)}</div>` : '';
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Koshi webPrint</title><link rel="icon" type="image/svg+xml" href="${FAVICON}"><style>${STYLE}</style></head>
<body><main>
<header><div class="brand">${logo.trim().replace('role="img" aria-label="Koshi webPrint"', 'aria-hidden="true"')}<h1>Koshi webPrint</h1></div><p class="muted">Prints from web apps on this computer, with no print dialog. Version ${escape(view.version)}, running.</p></header>
${welcome}${notice}${ask}
${printerSection(view)}
${pagesSection(view)}
${labelsSection(view)}
${sitesSection(view)}
<footer class="muted">${PLATFORM === 'windows' ? 'To remove it, open Windows Settings, then Apps, and uninstall Koshi webPrint.' : escape(removalHint())}</footer>
</main></body>
</html>`;
}
