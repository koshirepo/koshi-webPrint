/**
 * A ready client for web apps that print through Koshi webPrint. One file with no dependencies:
 * copy it into the app, or import it from this repository.
 *
 *   import { check, connectUrl, DOWNLOAD_URL, downloadUrl, openDrawer, print, printPdf, printRaw } from './koshi-webprint';
 *
 *   const found = await check();
 *   if (found.state === 'not-installed') window.open(downloadUrl() ?? DOWNLOAD_URL);   // then the person runs it
 *   if (found.state === 'not-connected') window.open(connectUrl());   // the person allows this site
 *   if (found.state === 'ready') {
 *     await print({ title: 'Receipt 42', lines: [{ kind: 'text', text: 'Hello' }] });
 *     if (found.status.printer.drawer) await openDrawer();
 *     await printPdf(await (await fetch('/certificates/42.pdf')).blob(), { title: 'Certificate', page: { size: 'A4', orientation: 'landscape' } });
 *     await printRaw('zpl', '^XA^FO40,40^A0N,40,40^FDShelf A-12^FS^XZ', { title: 'Label A-12' });
 *   }
 *
 * PROTOCOL.md describes what it sends, for apps that would rather write their own.
 *
 * Ask nothing of Koshi webPrint until the person has chosen to print with it on that computer:
 * a site reaching into the computer it runs on can make the browser ask for permission, and
 * nobody without Koshi webPrint should be asked.
 */

/** The protocol this client speaks: a version that answers another one may not take its jobs. */
export const PROTOCOL = 1;
/** Where Koshi webPrint listens unless it was set up otherwise. */
export const DEFAULT_PORT = 17777;
const RELEASES = 'https://github.com/koshirepo/koshi-webprint/releases/latest/download';
/** The installer for Windows, always the latest release. */
export const DOWNLOAD_URL = `${RELEASES}/koshi-webprint-setup.exe`;
/** The latest release for each kind of computer. One download serves Macs with Apple silicon and with Intel. */
export const DOWNLOAD_URLS = {
  windows: DOWNLOAD_URL,
  macos: `${RELEASES}/koshi-webprint-macos.zip`,
  linux: `${RELEASES}/koshi-webprint-linux-x64.tar.gz`,
  'linux-arm64': `${RELEASES}/koshi-webprint-linux-arm64.tar.gz`,
} as const;

interface BrowserInfo {
  userAgent?: string;
  platform?: string;
  maxTouchPoints?: number;
  userAgentData?: { platform?: string };
}

/**
 * The download for the computer this page runs on, as far as its browser tells (Windows when it
 * does not). Null on a phone or a tablet, and on a Chromebook: Koshi webPrint does not run there.
 */
export function downloadUrl(browser: BrowserInfo | undefined = typeof navigator === 'undefined' ? undefined : (navigator as BrowserInfo)): string | null {
  const agent = browser?.userAgent ?? '';
  const platform = (browser?.userAgentData?.platform || browser?.platform || '').toLowerCase();
  // An iPad asks for pages as a Mac does, but it is touched.
  if (/iphone|ipad|ipod|android|cros/i.test(agent) || platform === 'chrome os' || (platform.includes('mac') && (browser?.maxTouchPoints ?? 0) > 1)) return null;
  if (platform.includes('mac') || /mac os x/i.test(agent)) return DOWNLOAD_URLS.macos;
  if (platform.includes('linux') || /linux|x11/i.test(agent)) return /aarch64|arm64|armv8/i.test(`${platform} ${agent}`) ? DOWNLOAD_URLS['linux-arm64'] : DOWNLOAD_URLS.linux;
  return DOWNLOAD_URLS.windows;
}

export type PrintAlign = 'left' | 'center' | 'right';

/**
 * One line of a document. A `pair` is a label on the left and a value on the right, the way
 * receipts show amounts; when both do not fit on one line, the value goes under the label.
 */
export type PrintLine =
  /** `large` is twice the size: a heading, an amount to stand out. Up to 1000 characters. */
  | { kind: 'text'; text: string; align?: PrintAlign; bold?: boolean; large?: boolean }
  /** Up to 300 characters each side. */
  | { kind: 'pair'; left: string; right: string; bold?: boolean; large?: boolean }
  /** A line across the paper. */
  | { kind: 'rule' }
  /** Some space. */
  | { kind: 'gap' };

/** A document laid out as lines: a receipt, a slip, a ticket. */
export interface PrintJob {
  /** What the job is called in the printer's queue, such as a receipt number. 1 to 100 characters. */
  title: string;
  /** 1 to 400 lines. */
  lines: PrintLine[];
  /** 1 to 5; 1 if left out. */
  copies?: number;
  /** A printer by its name, from `getPrinters()`. Left out: the printer set up for receipts. */
  printer?: string;
}

export type PaperName = 'A3' | 'A4' | 'A5' | 'A6' | 'Letter' | 'Legal';

/** How a document goes on the paper. Lengths are in millimetres; everything may be left out. */
export interface PageOptions {
  /** Paper by name, or its size. Left out: the paper the printer is set up with. */
  size?: PaperName | { width: number; height: number };
  /** Left out: each page turned to suit. */
  orientation?: 'portrait' | 'landscape';
  /** Blank space at the edges, 0 to 100: one for all four, or each. */
  margins?: number | { top?: number; right?: number; bottom?: number; left?: number };
  /** `shrink` (PDFs and pictures, unless told otherwise): smaller to fit when larger than the paper; `fit`: as large as fits; `actual` (web pages, unless told otherwise): its own size. */
  scale?: 'shrink' | 'fit' | 'actual';
  color?: 'color' | 'mono';
  duplex?: 'one-sided' | 'long-edge' | 'short-edge';
}

/** A PDF or a picture (PNG, JPEG) as base64, plain or as a `data:` address; or a web page. */
export type PrintDocument = { type: 'pdf'; data: string } | { type: 'image'; data: string } | { type: 'html'; html: string };

/** A finished document: certificates, reports, letters. Needs the `pdf`, `image` or `html` feature. */
export interface DocumentJob {
  title: string;
  document: PrintDocument;
  page?: PageOptions;
  copies?: number;
  /** A printer by its name, from `getPrinters()`. Left out: the printer set up for pages. */
  printer?: string;
}

/**
 * A printer's own language. `escpos` prints on the printer for receipts, the label languages
 * (`zpl`, `epl`, `tspl`, `cpcl`, `dpl`, `sbpl`) on the printer for labels; `escp` (dot-matrix) and
 * `pcl` only on a printer the job names.
 */
export type RawLanguage = 'escpos' | 'zpl' | 'epl' | 'tspl' | 'cpcl' | 'dpl' | 'sbpl' | 'escp' | 'pcl';
export type LabelLanguage = 'zpl' | 'epl' | 'tspl' | 'cpcl' | 'dpl' | 'sbpl';

/**
 * The printer's own commands, sent byte for byte: as base64 `data`, or as `text` with one byte
 * per character (each one of the first 256: `\x1b` is ESC). Needs the `raw` feature.
 */
export interface RawJob {
  title: string;
  raw: { language: RawLanguage; data: string } | { language: RawLanguage; text: string };
  copies?: number;
  /** A printer by its name, from `getPrinters()`. Left out: the printer for receipts or for labels, by language. */
  printer?: string;
}

/** `windows` and `cups`: a printer the computer knows, on Windows, and on macOS or Linux. */
export type PrinterKind = 'windows' | 'cups' | 'network' | 'folder';

/** What a version can do. One older than documents has `lines` alone, or no list at all. */
export type Feature = 'lines' | 'pdf' | 'image' | 'html' | 'printers' | 'page-options' | 'raw' | 'drawer' | 'printer-status';

/** What Koshi webPrint says about itself. */
export interface WebPrintStatus {
  agent: 'koshi-webprint';
  version: string;
  protocol: number;
  features: Feature[];
  /** Where receipts print. `escpos`: it takes ESC/POS commands; `drawer`: a cash drawer is plugged into it. */
  printer: { kind: PrinterKind; name: string; escpos: boolean; drawer: boolean };
  /** Where documents print. */
  pages: { kind: PrinterKind; name: string };
  /** Where label printers' commands print; null when none is set up. */
  labels: { kind: PrinterKind; name: string; language: LabelLanguage } | null;
}

/** The printers on the computer, for an app that lets people choose one per kind of job. */
export interface PrinterList {
  printers: { name: string; default: boolean }[];
  printer: WebPrintStatus['printer'];
  pages: WebPrintStatus['pages'];
  labels: WebPrintStatus['labels'];
}

/** What can be wrong with a printer. `paper-low` and `ink-low` do not stop it printing yet. */
export type PrinterProblem = 'not-found' | 'offline' | 'paused' | 'paper-out' | 'paper-jam' | 'cover-open' | 'ribbon-out' | 'ink-out' | 'output-full' | 'error' | 'paper-low' | 'ink-low';

/** How a printer is, as far as it tells. Needs the `printer-status` feature. */
export interface PrinterCondition {
  printer: { kind: PrinterKind; name: string };
  /** Whether it can print now; null when it does not say. */
  ready: boolean | null;
  problems: PrinterProblem[];
  /** Jobs waiting in Windows' queue for it; null for a printer without one. */
  jobs: number | null;
  /** In words, for the person at the computer. */
  message: string;
}

/**
 * A job a printer on the computer took while it cannot print it (switched off, out of paper): it
 * waits in the computer's print queue, and prints once the printer can. Show `message` as a warning.
 */
export interface PrintWaiting {
  problems: PrinterProblem[];
  message: string;
}

/** What printing answered: `waiting` when the job waits for the printer, else null. Versions before 0.8 never say. */
export interface PrintResult {
  waiting: PrintWaiting | null;
}

/** Whether the Koshi webPrint that answered can print what the app is about to send. */
export const supports = (status: Pick<WebPrintStatus, 'features'>, feature: Feature): boolean => (status.features ?? ['lines']).includes(feature);

/** What `check` found on this computer. */
export type WebPrintCheck =
  /** Running, and this site may print. */
  | { state: 'ready'; status: WebPrintStatus }
  /** Running, but this site is not allowed yet (or it is too old to answer): send the person to `connectUrl()`. */
  | { state: 'not-connected' }
  /** Not running: not installed, or not started. Offer `downloadUrl()` (or `DOWNLOAD_URL`). */
  | { state: 'not-installed' };

export interface WebPrintOptions {
  /** The port it listens on, if it was set up with another. */
  port?: number;
  /** For tests, or a runtime with its own. */
  fetch?: typeof fetch;
}

/**
 * Why a job did not print:
 * - `unreachable`: no answer this page may read. It is not running, it does not let this site print, or the browser kept the page from reaching this computer;
 * - `not-webprint`: something else answered on the port, or a version too old for this client;
 * - `rejected`: it would not take the job as written (the message says why);
 * - `not-set-up`: what the job needs is not set up on that computer: a label printer, a cash drawer, a receipt printer that takes ESC/POS (the message says what to do);
 * - `print-failed`: it took the job but the printer did not print it (out of paper, offline, jammed).
 */
export type WebPrintErrorCode = 'unreachable' | 'not-webprint' | 'rejected' | 'not-set-up' | 'print-failed';

export class WebPrintError extends Error {
  constructor(
    readonly code: WebPrintErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'WebPrintError';
  }
}

/** Always this computer: documents carry names and amounts, and go nowhere else. */
export const webPrintUrl = (port: number = DEFAULT_PORT): string => `http://127.0.0.1:${port}`;

/** Koshi webPrint's own page: which printer, which sites may print, a test page. */
export const settingsUrl = (port: number = DEFAULT_PORT): string => `${webPrintUrl(port)}/settings`;

/** Koshi webPrint's page, asking the person there to let `site` (this page's own, by default) print. */
export function connectUrl(options: WebPrintOptions & { site?: string } = {}): string {
  const site = options.site ?? globalThis.location?.origin;
  return `${settingsUrl(options.port)}${site ? `?site=${encodeURIComponent(site)}` : ''}`;
}

const isStatus = (body: unknown): body is WebPrintStatus => {
  const status = body as Partial<WebPrintStatus> | null;
  return (
    typeof status === 'object' &&
    status !== null &&
    status.agent === 'koshi-webprint' &&
    typeof status.version === 'string' &&
    typeof status.protocol === 'number' &&
    typeof status.printer?.name === 'string' &&
    typeof status.printer?.kind === 'string'
  );
};

async function call(options: WebPrintOptions, path: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const run = options.fetch ?? fetch;
  try {
    return await run(`${webPrintUrl(options.port)}${path}`, { ...init, credentials: 'omit', cache: 'no-store', signal: AbortSignal.timeout(timeoutMs) });
  } catch {
    // A refused site, Koshi webPrint not running and a browser that does not let the page
    // reach this computer all look the same from here.
    throw new WebPrintError('unreachable', 'Koshi webPrint did not answer. Check that it is running on this computer and allows this site, and that the browser may reach devices on this computer.');
  }
}

/** Koshi webPrint's status, read by a site it lets print. */
export async function getStatus(options: WebPrintOptions = {}): Promise<WebPrintStatus> {
  const response = await call(options, '/status', {}, 3000);
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok || !isStatus(body)) throw new WebPrintError('not-webprint', `Something other than Koshi webPrint answered on port ${options.port ?? DEFAULT_PORT}.`);
  if (body.protocol !== PROTOCOL) throw new WebPrintError('not-webprint', `This Koshi webPrint (${body.version}) speaks another version of the protocol. Install the current one.`);
  // One from before documents prints lines alone, on its one printer; one from before printer
  // commands has no label printer, and says nothing of ESC/POS or a drawer.
  return {
    ...body,
    features: Array.isArray(body.features) ? body.features : ['lines'],
    printer: { ...body.printer, escpos: body.printer.escpos ?? false, drawer: body.printer.drawer ?? false },
    pages: body.pages ?? { kind: body.printer.kind, name: body.printer.name },
    labels: body.labels ?? null,
  };
}

/** What a failed request's answer says, as an error to throw. */
async function failure(response: Response, fallback: string): Promise<WebPrintError> {
  const body = (await response.json().catch(() => null)) as { message?: unknown } | null;
  const message = typeof body?.message === 'string' ? body.message : fallback;
  const code: WebPrintErrorCode = response.status === 502 ? 'print-failed' : response.status === 409 ? 'not-set-up' : response.status === 403 ? 'unreachable' : response.status === 404 ? 'not-webprint' : 'rejected';
  return new WebPrintError(code, message);
}

/**
 * Whether Koshi webPrint runs on this computer at all, even where it does not let this site print:
 * it answers, though this page cannot read the answer.
 */
export async function isRunning(options: WebPrintOptions = {}): Promise<boolean> {
  const run = options.fetch ?? fetch;
  try {
    await run(`${webPrintUrl(options.port)}/favicon.ico`, { mode: 'no-cors', credentials: 'omit', cache: 'no-store', signal: AbortSignal.timeout(2000) });
    return true;
  } catch {
    return false;
  }
}

/** What there is on this computer: Koshi webPrint ready for this site, one to connect, or none. */
export async function check(options: WebPrintOptions = {}): Promise<WebPrintCheck> {
  try {
    return { state: 'ready', status: await getStatus(options) };
  } catch {
    return (await isRunning(options)) ? { state: 'not-connected' } : { state: 'not-installed' };
  }
}

/**
 * Prints a job, or throws a `WebPrintError` that says in words a person can act on why not. A job
 * the printer cannot print yet comes back with `waiting`: say so, as it is not on paper.
 */
export async function print(job: PrintJob | DocumentJob | RawJob, options: WebPrintOptions = {}): Promise<PrintResult> {
  // A Windows printer can take a few seconds to start, a jammed one longer, and a long document
  // longer still: Koshi webPrint answers once it is printed.
  const timeoutMs = 'document' in job ? 5 * 60_000 : 90_000;
  const response = await call(options, '/print', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(job) }, timeoutMs);
  if (!response.ok) throw await failure(response, `Koshi webPrint refused the job (${response.status}).`);
  const body = (await response.json().catch(() => null)) as { waiting?: Partial<PrintWaiting> } | null;
  const waiting = body?.waiting;
  return { waiting: typeof waiting?.message === 'string' ? { problems: Array.isArray(waiting.problems) ? waiting.problems : [], message: waiting.message } : null };
}

/* --------------------------------- documents --------------------------------- */

/** What a document job says besides the document. */
export type DocumentOptions = Omit<DocumentJob, 'document'>;

/** File contents as base64: a `Blob` or `File`, bytes, or base64 already (plain or a `data:` address). */
export async function toBase64(data: Blob | ArrayBuffer | Uint8Array | string): Promise<string> {
  if (typeof data === 'string') return data;
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data instanceof ArrayBuffer ? data : await data.arrayBuffer());
  let binary = '';
  for (let at = 0; at < bytes.length; at += 0x8000) binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(binary);
}

/** Prints a PDF, on the printer set up for pages unless the job names another. */
export async function printPdf(pdf: Blob | ArrayBuffer | Uint8Array | string, job: DocumentOptions, options: WebPrintOptions = {}): Promise<PrintResult> {
  return print({ ...job, document: { type: 'pdf', data: await toBase64(pdf) } }, options);
}

/** Prints a PNG or JPEG picture. */
export async function printImage(image: Blob | ArrayBuffer | Uint8Array | string, job: DocumentOptions, options: WebPrintOptions = {}): Promise<PrintResult> {
  return print({ ...job, document: { type: 'image', data: await toBase64(image) } }, options);
}

/**
 * Prints a web page, laid out as the browser prints it (CSS `@page` rules included). Its scripts do
 * not run; pictures, styles and fonts load from this site and from https addresses, and relative
 * addresses are read from this site.
 */
export async function printHtml(html: string, job: DocumentOptions, options: WebPrintOptions = {}): Promise<PrintResult> {
  return print({ ...job, document: { type: 'html', html } }, options);
}

/** The printers on the computer, and which are set up for receipts, pages and labels. Needs the `printers` feature. */
export async function getPrinters(options: WebPrintOptions = {}): Promise<PrinterList> {
  const response = await call(options, '/printers', {}, 30_000);
  const body = (await response.json().catch(() => null)) as (PrinterList & { message?: string }) | null;
  if (!response.ok || !Array.isArray(body?.printers)) throw new WebPrintError(response.status === 404 ? 'not-webprint' : 'print-failed', body?.message ?? 'Koshi webPrint did not say which printers there are.');
  return { ...body, labels: body.labels ?? null };
}

/* ------------------------------ printer commands ------------------------------ */

/**
 * Sends the printer's own commands, as they are: ESC/POS to the printer for receipts, ZPL, TSPL and
 * the other label languages to the printer for labels, or anything to the printer the job names.
 * A string goes one byte per character (each one of the first 256); for anything else, such as
 * UTF-8 text in ZPL (`^CI28`), send bytes: `new TextEncoder().encode(zpl)`. Needs the `raw` feature.
 *
 *   await printRaw('zpl', '^XA^FO40,40^A0N,40,40^FDHello^FS^XZ', { title: 'Label 42' });
 *   await printRaw('escpos', '\x1b@Hello\n\x1dVB\x03', { title: 'Receipt 42' });
 */
export async function printRaw(language: RawLanguage, commands: string | Blob | ArrayBuffer | Uint8Array, job: Omit<RawJob, 'raw'>, options: WebPrintOptions = {}): Promise<PrintResult> {
  const raw = typeof commands === 'string' ? { language, text: commands } : { language, data: await toBase64(commands) };
  return print({ ...job, raw }, options);
}

/** Opens the cash drawer plugged into the receipt printer. Needs the `drawer` feature, and a drawer set up (`status.printer.drawer`). */
export async function openDrawer(options: WebPrintOptions = {}): Promise<void> {
  const response = await call(options, '/drawer', { method: 'POST' }, 30_000);
  if (!response.ok) throw await failure(response, `Koshi webPrint did not open the cash drawer (${response.status}).`);
}

/**
 * How a printer is: whether it can print now, and what is wrong (out of paper, cover open,
 * offline), as far as it tells. The printer set up for receipts, pages or labels, or one by name.
 * Needs the `printer-status` feature.
 */
export async function getPrinterStatus(which: 'receipts' | 'pages' | 'labels' | { printer: string } = 'receipts', options: WebPrintOptions = {}): Promise<PrinterCondition> {
  const query = typeof which === 'string' ? `for=${which}` : `printer=${encodeURIComponent(which.printer)}`;
  const response = await call(options, `/printer-status?${query}`, {}, 30_000);
  if (!response.ok) throw await failure(response, `Koshi webPrint did not say how the printer is (${response.status}).`);
  return (await response.json()) as PrinterCondition;
}
