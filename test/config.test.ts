import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigError, normalizeSite, readConfig, siteAllowed, wildcardTooWide, writeConfig } from '../src/config';

const folder = mkdtempSync(join(tmpdir(), 'koshi-webprint-config-'));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

describe('sites', () => {
  test('an address is kept as its site alone', () => {
    expect(normalizeSite('https://greenwood.example.com/dashboard/fees')).toBe('https://greenwood.example.com');
    expect(normalizeSite('http://greenwood.localhost:5183/')).toBe('http://greenwood.localhost:5183');
    expect(normalizeSite('https://*.example.com')).toBe('https://*.example.com');
    expect(normalizeSite('greenwood.example.com')).toBeNull();
    expect(normalizeSite('ftp://example.com')).toBeNull();
    expect(normalizeSite('https://user:pass@example.com')).toBeNull();
  });

  test('only the sites set up may print', () => {
    const sites = ['https://greenwood.example.com', 'http://*.localhost:5183'];
    expect(siteAllowed('https://greenwood.example.com', sites)).toBe(true);
    expect(siteAllowed('http://greenwood.example.com', sites)).toBe(false);
    expect(siteAllowed('https://evil.example.com', sites)).toBe(false);
    expect(siteAllowed('https://greenwood.example.com.evil.net', sites)).toBe(false);
    expect(siteAllowed(null, sites)).toBe(false);
    expect(siteAllowed('null', sites)).toBe(false);
  });

  test('a star is not taken in front of a name many owners have sites under', () => {
    for (const wide of ['https://*.com', 'https://*.in', 'https://*.co.in', 'https://*.co.uk', 'https://*.com.au', 'https://*.github.io', 'https://*.vercel.app', 'http://*.0.0.1']) {
      expect(normalizeSite(wide)).toBeNull();
      expect(wildcardTooWide(wide)).toBe(true);
    }
    expect(normalizeSite('https://*.greenwood.co.in')).toBe('https://*.greenwood.co.in');
    expect(normalizeSite('https://*.ksm.example.com')).toBe('https://*.ksm.example.com');
    expect(normalizeSite('http://*.localhost:5183')).toBe('http://*.localhost:5183');
    expect(wildcardTooWide('https://*.example.com')).toBe(false);
    expect(wildcardTooWide('https://github.io')).toBe(false);
  });

  test('a star stands for one school name, not for anything deeper or for none', () => {
    const sites = ['http://*.localhost:5183'];
    expect(siteAllowed('http://greenwood.localhost:5183', sites)).toBe(true);
    expect(siteAllowed('http://a.b.localhost:5183', sites)).toBe(false);
    expect(siteAllowed('http://localhost:5183', sites)).toBe(false);
    expect(siteAllowed('http://greenwood.localhost:5184', sites)).toBe(false);
    expect(siteAllowed('https://greenwood.localhost:5183', sites)).toBe(false);
  });
});

describe('the setup file', () => {
  test('without a file the agent prints on the default printer for no site', () => {
    expect(readConfig(join(folder, 'missing.json'))).toEqual({ port: 17777, sites: [], printer: { kind: 'windows' } });
  });

  test('a setup is written with its defaults and read back', () => {
    const path = join(folder, 'nested', 'koshi-webprint.json');
    writeConfig(path, { sites: ['https://greenwood.example.com/fees'], printer: { kind: 'network', host: '192.168.1.50' } });
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({
      port: 17777,
      sites: ['https://greenwood.example.com'],
      printer: { kind: 'network', host: '192.168.1.50', port: 9100, columns: 48, cut: true },
    });
    expect(readConfig(path).printer).toEqual({ kind: 'network', host: '192.168.1.50', port: 9100, columns: 48, cut: true });
  });

  test('a broken file says what is wrong with it', () => {
    const path = join(folder, 'broken.json');
    writeFileSync(path, '{ not json');
    expect(() => readConfig(path)).toThrow(ConfigError);
    writeFileSync(path, JSON.stringify({ sites: ['not a site'] }));
    expect(() => readConfig(path)).toThrow(/not a site address/);
  });
});
