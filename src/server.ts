/**
 * What the agent answers on `http://127.0.0.1`.
 *
 * Printing is for the sites it was set up for alone: the browser names the page's site in
 * `Origin`, which a page cannot change, and the agent refuses every other site outright (a refused
 * request is not even printed, and the site is told nothing it can read). The settings page is the
 * agent's own (see `settings.ts`). The agent also refuses any request addressed to another name,
 * so a site that points its own name at this computer cannot reach it either.
 */
import { AGENT_HEADER, AGENT_NAME, PROTOCOL, printJob, type AgentStatus, type PrintedJob } from './protocol';
import { siteAllowed } from './config';
import { PrintError, type WindowsPrinter } from './printers';
import { isSettingsPath, settingsHandler } from './settings';
import type { AgentState } from './state';

/** More than any receipt; enough to stop a runaway request. */
const MAX_BODY_BYTES = 512 * 1024;

/** On every answer, so the installer can tell the agent from another program on its port. */

export interface AgentOptions {
  state: AgentState;
  version: string;
  log?: (message: string) => void;
  /** The printers this computer has, for the settings page. */
  listPrinters?: () => Promise<WindowsPrinter[]>;
}

/** Runs jobs one after another, so two receipts never mix on the paper. */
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

export function createHandler({ state, version, log = () => {}, listPrinters = async () => [] }: AgentOptions): (request: Request) => Promise<Response> {
  const { port } = state.config;
  const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]);
  const queue = oneAtATime();
  const print = (job: PrintedJob) => queue(() => state.printer.print(job));
  const settings = settingsHandler({ state, version, log, listPrinters, print });

  const printFor = async (job: PrintedJob, origin: string, headers: Record<string, string>): Promise<Response> => {
    try {
      await print(job);
      log(`printed "${job.title}" for ${origin}`);
      return json({ ok: true }, 200, headers);
    } catch (error) {
      const message = error instanceof PrintError ? error.message : 'The job could not be printed.';
      log(`"${job.title}" did not print: ${error instanceof Error ? error.message : String(error)}`);
      return json({ error: 'print_failed', message }, 502, headers);
    }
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
      const status: AgentStatus = { agent: AGENT_NAME, version, protocol: PROTOCOL, printer: { kind: state.printer.kind, name: state.printer.name } };
      return json(status, 200, cors);
    }
    if (request.method === 'POST' && url.pathname === '/print') {
      if (!(request.headers.get('content-type') ?? '').toLowerCase().startsWith('application/json')) return json({ error: 'unsupported_media_type', message: 'Send the job as JSON.' }, 415, cors);
      const text = await request.text();
      if (text.length > MAX_BODY_BYTES) return json({ error: 'too_large', message: 'The job is too large to print.' }, 413, cors);
      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        return json({ error: 'invalid_job', message: 'The job is not valid JSON.' }, 400, cors);
      }
      const parsed = printJob.safeParse(body);
      if (!parsed.success) return json({ error: 'invalid_job', message: 'The job is not one this agent can print. Update Print Companion.' }, 422, cors);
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
