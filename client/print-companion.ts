/**
 * A ready client for web apps that print through Print Companion. One file with no dependencies:
 * copy it into the app, or import it from this repository.
 *
 *   import { check, connectUrl, DOWNLOAD_URL, print } from './print-companion';
 *
 *   const found = await check();
 *   if (found.state === 'not-installed') window.open(DOWNLOAD_URL);   // then the person runs it
 *   if (found.state === 'not-connected') window.open(connectUrl());   // the person allows this site
 *   if (found.state === 'ready') await print({ title: 'Receipt 42', lines: [{ kind: 'text', text: 'Hello' }] });
 *
 * PROTOCOL.md describes what it sends, for apps that would rather write their own.
 *
 * Ask nothing of the companion until the person has chosen to print with it on that computer:
 * a site reaching into the computer it runs on can make the browser ask for permission, and
 * nobody without the companion should be asked.
 */

/** The protocol this client speaks: a companion that answers another one may not take its jobs. */
export const PROTOCOL = 1;
/** Where the companion listens unless it was set up otherwise. */
export const DEFAULT_PORT = 17777;
/** The installer for Windows, always the latest release. */
export const DOWNLOAD_URL = 'https://github.com/koshirepo/print-companion/releases/latest/download/print-companion-setup.exe';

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

export interface PrintJob {
  /** What the job is called in the printer's queue, such as a receipt number. 1 to 100 characters. */
  title: string;
  /** 1 to 400 lines. */
  lines: PrintLine[];
  /** 1 to 5; 1 if left out. */
  copies?: number;
}

export type PrinterKind = 'windows' | 'network' | 'folder';

/** What the companion says about itself. */
export interface CompanionStatus {
  agent: 'print-companion';
  version: string;
  protocol: number;
  printer: { kind: PrinterKind; name: string };
}

/** What `check` found on this computer. */
export type CompanionCheck =
  /** Running, and this site may print. */
  | { state: 'ready'; status: CompanionStatus }
  /** Running, but this site is not allowed yet (or it is too old to answer): send the person to `connectUrl()`. */
  | { state: 'not-connected' }
  /** Not running: not installed, or not started. Offer `DOWNLOAD_URL`. */
  | { state: 'not-installed' };

export interface CompanionOptions {
  /** The port it listens on, if it was set up with another. */
  port?: number;
  /** For tests, or a runtime with its own. */
  fetch?: typeof fetch;
}

/**
 * Why a job did not print:
 * - `unreachable`: no answer this page may read. It is not running, it does not let this site print, or the browser kept the page from reaching this computer;
 * - `not-companion`: something else answered on the port, or a companion too old for this client;
 * - `rejected`: it would not take the job as written (the message says why);
 * - `print-failed`: it took the job but the printer did not print it (out of paper, offline, jammed).
 */
export type PrintCompanionErrorCode = 'unreachable' | 'not-companion' | 'rejected' | 'print-failed';

export class PrintCompanionError extends Error {
  constructor(
    readonly code: PrintCompanionErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'PrintCompanionError';
  }
}

/** Always this computer: documents carry names and amounts, and go nowhere else. */
export const companionUrl = (port: number = DEFAULT_PORT): string => `http://127.0.0.1:${port}`;

/** The companion's own page: which printer, which sites may print, a test page. */
export const settingsUrl = (port: number = DEFAULT_PORT): string => `${companionUrl(port)}/settings`;

/** The companion's page, asking the person there to let `site` (this page's own, by default) print. */
export function connectUrl(options: CompanionOptions & { site?: string } = {}): string {
  const site = options.site ?? globalThis.location?.origin;
  return `${settingsUrl(options.port)}${site ? `?site=${encodeURIComponent(site)}` : ''}`;
}

const isStatus = (body: unknown): body is CompanionStatus => {
  const status = body as Partial<CompanionStatus> | null;
  return (
    typeof status === 'object' &&
    status !== null &&
    status.agent === 'print-companion' &&
    typeof status.version === 'string' &&
    typeof status.protocol === 'number' &&
    typeof status.printer?.name === 'string' &&
    typeof status.printer?.kind === 'string'
  );
};

async function call(options: CompanionOptions, path: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const run = options.fetch ?? fetch;
  try {
    return await run(`${companionUrl(options.port)}${path}`, { ...init, credentials: 'omit', cache: 'no-store', signal: AbortSignal.timeout(timeoutMs) });
  } catch {
    // A refused site, a companion that is not running and a browser that does not let the page
    // reach this computer all look the same from here.
    throw new PrintCompanionError('unreachable', 'Print Companion did not answer. Check that it is running on this computer and allows this site, and that the browser may reach devices on this computer.');
  }
}

/** The companion's status, read by a site it lets print. */
export async function getStatus(options: CompanionOptions = {}): Promise<CompanionStatus> {
  const response = await call(options, '/status', {}, 3000);
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok || !isStatus(body)) throw new PrintCompanionError('not-companion', `Something other than Print Companion answered on port ${options.port ?? DEFAULT_PORT}.`);
  if (body.protocol !== PROTOCOL) throw new PrintCompanionError('not-companion', `This Print Companion (${body.version}) speaks another version of the protocol. Install the current one.`);
  return body;
}

/**
 * Whether a companion runs on this computer at all, even one that does not let this site print:
 * it answers, though this page cannot read the answer.
 */
export async function isRunning(options: CompanionOptions = {}): Promise<boolean> {
  const run = options.fetch ?? fetch;
  try {
    await run(`${companionUrl(options.port)}/favicon.ico`, { mode: 'no-cors', credentials: 'omit', cache: 'no-store', signal: AbortSignal.timeout(2000) });
    return true;
  } catch {
    return false;
  }
}

/** What there is on this computer: a companion ready for this site, one to connect, or none. */
export async function check(options: CompanionOptions = {}): Promise<CompanionCheck> {
  try {
    return { state: 'ready', status: await getStatus(options) };
  } catch {
    return (await isRunning(options)) ? { state: 'not-connected' } : { state: 'not-installed' };
  }
}

/** Prints a job, or throws a `PrintCompanionError` that says in words a person can act on why not. */
export async function print(job: PrintJob, options: CompanionOptions = {}): Promise<void> {
  // A Windows printer can take a few seconds to start; a jammed one, longer.
  const response = await call(options, '/print', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(job) }, 90_000);
  if (response.ok) return;
  const body = (await response.json().catch(() => null)) as { message?: unknown } | null;
  const message = typeof body?.message === 'string' ? body.message : `Print Companion refused the job (${response.status}).`;
  throw new PrintCompanionError(response.status === 502 ? 'print-failed' : response.status === 403 ? 'unreachable' : 'rejected', message);
}
