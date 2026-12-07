import { describe, expect, test } from 'bun:test';
import type { PrintedJob } from '../src/protocol';
import { agentConfig } from '../src/config';
import { PrintError, type Printer } from '../src/printers';
import { createHandler, oneAtATime } from '../src/server';
import { agentState } from '../src/state';

const SITE = 'https://greenwood.example.com';
const config = agentConfig.parse({ sites: [SITE] });

function agent(print: Printer['print'] = async () => {}) {
  const printed: PrintedJob[] = [];
  const printer: Printer = {
    kind: 'windows',
    name: 'Counter printer',
    print: async (job) => {
      await print(job);
      printed.push(job);
    },
  };
  const state = agentState(config, undefined, () => printer);
  const handle = createHandler({ state, version: '9.9.9' });
  return { handle, printed, state };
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
    expect(await response.json()).toEqual({ agent: 'print-companion', version: '9.9.9', protocol: 1, printer: { kind: 'windows', name: 'Counter printer' } });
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
      expect(response.headers.get('x-print-companion')).toBe('9.9.9');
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

describe('printing', () => {
  test('a job is checked and printed', async () => {
    const { handle, printed } = agent();
    const response = await handle(post(job));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(printed).toEqual([{ title: 'Receipt RCT-1', copies: 1, lines: [{ kind: 'text', text: 'Hello', align: 'left', bold: false, large: false }] }]);
  });

  test('only JSON is taken, so a page cannot post a form at it', async () => {
    const { handle, printed } = agent();
    expect((await handle(post(job, { contentType: 'text/plain' }))).status).toBe(415);
    expect(printed).toHaveLength(0);
  });

  test('a job the agent does not understand is refused', async () => {
    const { handle, printed } = agent();
    expect((await handle(post('{ nope'))).status).toBe(400);
    expect((await handle(post({ title: 'x', lines: [{ kind: 'barcode' }] }))).status).toBe(422);
    expect((await handle(post({ title: 'x', lines: [] }))).status).toBe(422);
    expect(printed).toHaveLength(0);
  });

  test('a printer problem comes back in words the cashier can act on', async () => {
    const { handle } = agent(async () => {
      throw new PrintError('There is no printer called POS-80 on this computer.');
    });
    const response = await handle(post(job));
    expect(response.status).toBe(502);
    expect(response.headers.get('access-control-allow-origin')).toBe(SITE);
    expect(await response.json()).toEqual({ error: 'print_failed', message: 'There is no printer called POS-80 on this computer.' });
  });

  test('anything else that goes wrong is not shown as it is', async () => {
    const { handle } = agent(async () => {
      throw new Error('EPERM C:\\Users\\someone\\secret');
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
