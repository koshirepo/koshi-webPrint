/**
 * What the agent answers on `http://127.0.0.1`.
 *
 * Printing is for the sites it was set up for alone: the browser names the page's site in
 * `Origin`, which a page cannot change, and the agent refuses every other site outright (a refused
 * request is not even printed, and the site is told nothing it can read). The settings page is the
 * agent's own (see `settings.ts`). The agent also refuses any request addressed to another name,
 * so a site that points its own name at this computer cannot reach it either.
 */
import {
  AGENT_HEADER,
  AGENT_NAME,
  FEATURES,
  PROTOCOL,
  documentJob,
  printJob,
  rawDestination,
  rawJob,
  type AgentStatus,
  type PrintedDocumentJob,
  type PrintedJob,
  type PrintedRawJob,
  type PrinterCondition,
  type PrinterList,
  type PrintWaiting,
} from './protocol';
import { isLocal, siteAllowed } from './config';
import { LOCAL_KIND, OS_NAME } from './platform';
import { conditionOf } from './condition';
import { NotSetUp, PrintError, printerFor, type Printer, type SystemPrinter } from './printers';
import { isSettingsPath, settingsHandler } from './settings';
import type { AgentState } from './state';

/** A document of 24 MB, in base64, and its job; enough to stop a runaway request. */
export const MAX_BODY_BYTES = 34 * 1024 * 1024;

/** How long how a printer is stays known: long enough to spare the computer, short enough to see it switched on. */
export const CONDITION_FRESH_MS = 5000;

/** Said after why a printer cannot print, when it took a job anyway. */
const QUEUE_NOTE = `The job waits in ${OS_NAME}’s print queue, and prints once the printer can.`;

/**
 * A request's body as text, or null when it is longer than `max` bytes. It is read to its end
 * either way, without keeping what is past the limit, so that the answer saying it is too large
 * reaches the browser rather than a connection cut off while it still sends.
 */
export async function bodyText(request: Request, max: number): Promise<string | null> {
  if (!request.body) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of request.body) {
    size += chunk.byteLength;
    if (size <= max) chunks.push(chunk);
  }
  return size > max ? null : Buffer.concat(chunks).toString('utf8');
}

export interface AgentOptions {
  state: AgentState;
  version: string;
  log?: (message: string) => void;
  /** The printers this computer has, for the settings page and `GET /printers`. */
  listPrinters?: () => Promise<SystemPrinter[]>;
  /** A printer a job names. */
  namedPrinter?: (name: string) => Printer;
}

/** Runs jobs one after another, so two jobs never mix on the paper. */
export function oneAtATime(): <T>(task: () => Promise<T>) => Promise<T> {
  let last: Promise<unknown> = Promise.resolve();
  return (task) => {
    const run = last.then(task, task);
    last = run.catch(() => undefined);
    return run;
  };
}

const json = (body: unknown, status: number, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers } });

export const NOT_SET_UP = {
  escpos: 'The printer for receipts is not set up as a receipt printer that takes ESC/POS commands. On Koshi webPrint’s page, choose the receipt printer and tick “It takes ESC/POS commands”.',
  labels: 'No printer for labels is set up. Choose one on Koshi webPrint’s page.',
  drawer: 'No cash drawer is set up. On Koshi webPrint’s page, tick “A cash drawer is plugged into the receipt printer”.',
};

/** What a site may know of the printers set up. */
function setUp(state: AgentState): Pick<AgentStatus, 'printer' | 'pages' | 'labels'> {
  const { printer, pages, labels } = state;
  return {
    printer: { kind: printer.kind, name: printer.name, escpos: printer.escpos, drawer: printer.openDrawer !== null },
    pages: { kind: pages.kind, name: pages.name },
    labels: labels ? { kind: labels.kind, name: labels.name, language: labels.language ?? 'zpl' } : null,
  };
}

export function createHandler({ state, version, log = () => {}, listPrinters = async () => [], namedPrinter = (name) => printerFor({ kind: LOCAL_KIND, name }) }: AgentOptions): (request: Request) => Promise<Response> {
  const { port } = state.config;
  const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]);
  const queue = oneAtATime();
  /** The printer a job is being sent to now: a printer on the network takes one connection at a time. */
  let busy: Printer | null = null;
  const onPrinter = <T>(printer: Printer, task: () => Promise<T>): Promise<T> =>
    queue(async () => {
      busy = printer;
      try {
        return await task();
      } finally {
        busy = null;
      }
    });

  /** The printer a job names, or else the one set up for its kind. */
  const printerOf = (job: { printer?: string }, setUpFor: Printer): Printer => (job.printer ? namedPrinter(job.printer) : setUpFor);
  const rawPrinterOf = (job: PrintedRawJob): Printer => {
    if (job.printer) return namedPrinter(job.printer);
    if (rawDestination(job.raw.language) === 'labels') {
      if (!state.labels) throw new NotSetUp(NOT_SET_UP.labels);
      return state.labels;
    }
    if (!state.printer.escpos) throw new NotSetUp(NOT_SET_UP.escpos);
    return state.printer;
  };

  const print = (job: PrintedJob) => {
    const printer = printerOf(job, state.printer);
    return onPrinter(printer, () => printer.print(job));
  };
  const printDocument = (job: PrintedDocumentJob, origin: string | null) => {
    const printer = printerOf(job, state.pages);
    return onPrinter(printer, () => printer.printDocument(job, origin));
  };
  const printRaw = (job: PrintedRawJob, printer: Printer = rawPrinterOf(job)) => onPrinter(printer, () => printer.printRaw(job));
  const openDrawer = () => {
    const { printer } = state;
    if (!printer.openDrawer) throw new NotSetUp(NOT_SET_UP.drawer);
    return onPrinter(printer, printer.openDrawer);
  };
  /**
   * How a printer is. Asking can take a few seconds (Windows' queue is asked through PowerShell),
   * so an answer serves everyone who asks for a few seconds more, and those who ask meanwhile wait
   * for the same answer: sites that check every so often, the settings page, a job just sent.
   */
  const conditions = new Map<string, { at: number; condition: Promise<PrinterCondition> }>();
  const checkPrinter = async (printer: Printer): Promise<PrinterCondition> => {
    // A printer on the network that is printing a job is not asked how it is: it would not answer until done.
    if (printer.kind === 'network' && busy?.name === printer.name) return { ...conditionOf(printer, [], null), message: `${printer.name} is printing.` };
    const key = `${printer.kind}:${printer.name}`;
    const known = conditions.get(key);
    if (known && Date.now() - known.at < CONDITION_FRESH_MS) return known.condition;
    const condition = printer.condition().catch(() => conditionOf(printer, [], null, false, `${printer.name} did not say how it is.`));
    conditions.set(key, { at: Date.now(), condition });
    // Fresh from when it was answered, not from when it was asked.
    void condition.then(() => {
      if (conditions.get(key)?.condition === condition) conditions.set(key, { at: Date.now(), condition });
    });
    return condition;
  };
  const settings = settingsHandler({ state, version, log, listPrinters, print, printDocument, printRaw, openDrawer, conditionOf: checkPrinter });

  /**
   * Runs a job, or opens the drawer, and answers with how it went. A printer on this computer takes
   * a job even while it cannot print it, and the computer's print queue keeps it: so it is asked,
   * while the job goes, how it is, and when it cannot print the answer says the job waits, and why.
   */
  const attempt = async (what: string, where: () => string, run: () => Promise<void>, origin: string, headers: Record<string, string>, printer?: () => Printer): Promise<Response> => {
    try {
      const target = printer?.();
      const asked = target && isLocal(target.kind) ? checkPrinter(target) : null;
      await run();
      const condition = asked ? await asked : null;
      const waiting: PrintWaiting | null = condition?.ready === false ? { problems: condition.problems, message: `${condition.message} ${QUEUE_NOTE}` } : null;
      log(`${what} on ${where()} for ${origin}${waiting ? `; it waits: ${condition!.message}` : ''}`);
      return json(waiting ? { ok: true, waiting } : { ok: true }, 200, headers);
    } catch (error) {
      if (error instanceof NotSetUp) {
        log(`${what}: not done for ${origin}, as it is not set up`);
        return json({ error: 'not_set_up', message: error.message }, 409, headers);
      }
      const message = error instanceof PrintError ? error.message : 'The job could not be printed.';
      log(`${what}: failed on ${where()}: ${error instanceof Error ? error.message : String(error)}`);
      return json({ error: 'print_failed', message }, 502, headers);
    }
  };

  const printFor = (job: PrintedJob | PrintedDocumentJob | PrintedRawJob, origin: string, headers: Record<string, string>): Promise<Response> => {
    if ('raw' in job) {
      return attempt(`printed "${job.title}" (${job.raw.language}, ${job.raw.bytes.length} bytes)`, () => job.printer ?? rawPrinterOf(job).name, () => printRaw(job), origin, headers, () => rawPrinterOf(job));
    }
    if ('document' in job) {
      return attempt(`printed "${job.title}" (${job.document.type})`, () => job.printer ?? state.pages.name, () => printDocument(job, origin), origin, headers, () => printerOf(job, state.pages));
    }
    return attempt(`printed "${job.title}"`, () => job.printer ?? state.printer.name, () => print(job), origin, headers, () => printerOf(job, state.printer));
  };

  const route = async (request: Request, url: URL): Promise<Response> => {
    if (isSettingsPath(url.pathname)) return settings(request, url);
    // Browsers ask for it with every page; it is not worth a line in the log.
    if (url.pathname === '/favicon.ico') return new Response(null, { status: 404 });
    const origin = request.headers.get('origin');
    // Another site gets nothing it can read, not even that the agent is here.
    if (!siteAllowed(origin, state.config.sites)) {
      log(`refused ${request.method} ${url.pathname} from ${origin ?? 'a request without a site'}`);
      return new Response('Forbidden', { status: 403 });
    }
    const cors = { 'Access-Control-Allow-Origin': origin!, Vary: 'Origin' };

    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          ...cors,
          'Access-Control-Allow-Methods': 'GET, POST',
          'Access-Control-Allow-Headers': 'Content-Type',
          'Access-Control-Max-Age': '600',
          // A public site reaching this computer: Chrome asks first (Private Network Access).
          ...(request.headers.get('access-control-request-private-network') === 'true' ? { 'Access-Control-Allow-Private-Network': 'true' } : {}),
        },
      });
    }
    if (request.method === 'GET' && url.pathname === '/status') {
      const status: AgentStatus = { agent: AGENT_NAME, version, protocol: PROTOCOL, features: [...FEATURES], ...setUp(state) };
      return json(status, 200, cors);
    }
    if (request.method === 'GET' && url.pathname === '/printers') {
      const printers = await listPrinters().catch(() => null);
      if (!printers) return json({ error: 'printers_unknown', message: `${OS_NAME} did not say which printers this computer has.` }, 502, cors);
      const list: PrinterList = { printers: printers.map((printer) => ({ name: printer.name, default: printer.isDefault })), ...setUp(state) };
      return json(list, 200, cors);
    }
    if (request.method === 'GET' && url.pathname === '/printer-status') {
      const named = url.searchParams.get('printer')?.trim();
      const kind = url.searchParams.get('for') ?? 'receipts';
      if (!named && !['receipts', 'pages', 'labels'].includes(kind)) return json({ error: 'invalid_request', message: 'Ask for=receipts, pages or labels, or printer=<name>.' }, 400, cors);
      if (!named && kind === 'labels' && !state.labels) return json({ error: 'not_set_up', message: NOT_SET_UP.labels }, 409, cors);
      const printer = named ? namedPrinter(named.slice(0, 260)) : kind === 'pages' ? state.pages : kind === 'labels' ? state.labels! : state.printer;
      return json(await checkPrinter(printer), 200, cors);
    }
    if (request.method === 'POST' && url.pathname === '/drawer') {
      return attempt('opened the cash drawer', () => state.printer.name, openDrawer, origin!, cors);
    }
    if (request.method === 'POST' && url.pathname === '/print') {
      if (!(request.headers.get('content-type') ?? '').toLowerCase().startsWith('application/json')) return json({ error: 'unsupported_media_type', message: 'Send the job as JSON.' }, 415, cors);
      const text = await bodyText(request, MAX_BODY_BYTES);
      if (text === null) return json({ error: 'too_large', message: 'The job is too large to print: up to 34 MB can be sent.' }, 413, cors);
      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        return json({ error: 'invalid_job', message: 'The job is not valid JSON.' }, 400, cors);
      }
      // A finished document, the printer's own commands, or else lines.
      const given = typeof body === 'object' && body !== null ? body : {};
      const parsed = 'document' in given ? documentJob.safeParse(body) : 'raw' in given ? rawJob.safeParse(body) : printJob.safeParse(body);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const where = issue?.path.length ? `${issue.path.join('.')}: ` : '';
        return json({ error: 'invalid_job', message: `The job is not one Koshi webPrint can print (${where}${issue?.message ?? 'not a job'}). If the app is newer than Koshi webPrint, update Koshi webPrint.` }, 422, cors);
      }
      return printFor(parsed.data, origin!, cors);
    }
    return json({ error: 'not_found', message: 'Nothing here.' }, 404, cors);
  };

  return async (request) => {
    if (!hosts.has(request.headers.get('host') ?? '')) return new Response('Misdirected request', { status: 421 });
    const response = await route(request, new URL(request.url));
    response.headers.set(AGENT_HEADER, version);
    return response;
  };
}
