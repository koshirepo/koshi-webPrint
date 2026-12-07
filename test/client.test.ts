import { describe, expect, test } from 'bun:test';
import * as client from '../client/print-companion';
import { agentConfig } from '../src/config';
import { PrintError, type Printer } from '../src/printers';
import { DEFAULT_PORT, PROTOCOL, type AgentStatus, type PrintJob as ServerPrintJob, type PrintedJob } from '../src/protocol';
import { createHandler } from '../src/server';
import { agentState } from '../src/state';

const SITE = 'https://app.example.com';

// The client keeps its own copy of the types, so it has no dependencies; they must say the same.
const sameJob = (job: client.PrintJob): ServerPrintJob => job;
const sameJobBack = (job: ServerPrintJob): client.PrintJob => job;
const sameStatus = (status: AgentStatus): client.CompanionStatus => status;
void [sameJob, sameJobBack, sameStatus];

/** A browser on `site`, talking to a companion that lets `allowed` print; `running: false` is none at all. */
function browser({ site = SITE, allowed = [SITE], running = true, print }: { site?: string; allowed?: string[]; running?: boolean; print?: Printer['print'] } = {}) {
  const printed: PrintedJob[] = [];
  const printer: Printer = { kind: 'windows', name: 'Counter printer', print: async (job) => (await print?.(job), void printed.push(job)) };
  const handle = createHandler({ state: agentState(agentConfig.parse({ sites: allowed }), undefined, () => printer), version: '9.9.9' });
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
  return { fetch, printed };
}

const job: client.PrintJob = { title: 'Receipt 42', lines: [{ kind: 'text', text: 'Hello', bold: true }, { kind: 'rule' }, { kind: 'pair', left: 'Total', right: '10.00' }] };

describe('the client', () => {
  test('agrees with the companion on the port and the protocol', () => {
    expect(client.DEFAULT_PORT).toBe(DEFAULT_PORT);
    expect(client.PROTOCOL).toBe(PROTOCOL);
  });

  test('finds a companion ready for this site, and prints on it', async () => {
    const { fetch, printed } = browser();
    expect(await client.check({ fetch })).toEqual({ state: 'ready', status: { agent: 'print-companion', version: '9.9.9', protocol: PROTOCOL, printer: { kind: 'windows', name: 'Counter printer' } } });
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

  test('links to the companion on this computer alone', () => {
    expect(client.companionUrl()).toBe('http://127.0.0.1:17777');
    expect(client.settingsUrl(18000)).toBe('http://127.0.0.1:18000/settings');
    expect(client.connectUrl({ site: 'https://app.example.com' })).toBe('http://127.0.0.1:17777/settings?site=https%3A%2F%2Fapp.example.com');
    expect(client.DOWNLOAD_URL).toEndWith('/releases/latest/download/print-companion-setup.exe');
  });
});
