import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { icoFromPngs, pngSize } from '../scripts/ico';
import { agentCommand, installPlaces, registryValues, samePath } from '../src/install';

const env = { LOCALAPPDATA: 'C:\\Users\\asha\\AppData\\Local', APPDATA: 'C:\\Users\\asha\\AppData\\Roaming' };

describe('where the agent installs', () => {
  test('for one Windows user: their Programs folder, Start menu and part of the registry, needing no administrator', () => {
    expect(installPlaces(env)).toEqual({
      programDir: join('C:\\Users\\asha\\AppData\\Local', 'Programs', 'Print Companion'),
      exe: join('C:\\Users\\asha\\AppData\\Local', 'Programs', 'Print Companion', 'print-companion.exe'),
      shortcut: join('C:\\Users\\asha\\AppData\\Roaming', 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Print Companion.lnk'),
      registryRoot: 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion',
    });
  });

  test('a sandbox keeps a trial install away from the real places', () => {
    const places = installPlaces({ ...env, PRINT_COMPANION_SANDBOX: 'D:\\trial' });
    expect(places.exe).toBe(join('D:\\trial', 'Programs', 'Print Companion', 'print-companion.exe'));
    expect(places.shortcut).toBe(join('D:\\trial', 'Start Menu', 'Print Companion.lnk'));
    expect(places.registryRoot).toBe('HKCU:\\Software\\Print Companion Sandbox');
  });

  test('paths are compared the way Windows does', () => {
    expect(samePath('C:\\Users\\Asha\\x.exe', 'c:/users/asha/X.EXE')).toBe(true);
    expect(samePath('C:\\a\\x.exe', 'C:\\b\\x.exe')).toBe(false);
  });
});

describe('what the install writes', () => {
  const places = installPlaces(env);
  const values = registryValues(places, '0.2.0', 84_000, null, new Date('2026-12-07T10:00:00Z'));
  const value = (name: string) => values.find((one) => one.name === name);

  test('it starts the agent at sign-in, with no window', () => {
    expect(values[0]).toEqual({ key: 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run', name: 'Print Companion', value: `"${places.exe}" run`, type: 'String' });
  });

  test('it is listed in Settings > Apps, where it is uninstalled', () => {
    const key = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\PrintCompanion';
    expect(values.slice(1).every((one) => one.key === key)).toBe(true);
    expect(value('DisplayName')?.value).toBe('Print Companion');
    expect(value('DisplayVersion')?.value).toBe('0.2.0');
    expect(value('UninstallString')?.value).toBe(`"${places.exe}" uninstall`);
    expect(value('QuietUninstallString')?.value).toBe(`"${places.exe}" uninstall --quiet`);
    expect(value('InstallDate')?.value).toBe('20261207');
    expect(value('EstimatedSize')).toMatchObject({ value: 84_000, type: 'DWord' });
    expect(value('NoModify')).toMatchObject({ value: 1, type: 'DWord' });
  });

  test('a setup file named on the command line goes with every command', () => {
    expect(agentCommand('C:\\a\\print-companion.exe', 'run', 'D:\\My setup\\agent.json')).toBe('"C:\\a\\print-companion.exe" run --config "D:\\My setup\\agent.json"');
    expect(registryValues(places, '0.2.0', 1, 'D:\\s.json')[0]?.value).toBe(`"${places.exe}" run --config "D:\\s.json"`);
  });
});

describe('the program’s icon', () => {
  test('is made of the app’s own icons, each kept as a PNG', () => {
    const icons = ['icon-48.png', 'icon-256.png'].map((name) => readFileSync(join(import.meta.dir, '..', 'assets', name)));
    const ico = icoFromPngs(icons);
    const view = new DataView(ico.buffer);
    expect([view.getUint16(0, true), view.getUint16(2, true), view.getUint16(4, true)]).toEqual([0, 1, 2]);
    expect([ico[6], ico[7]]).toEqual([48, 48]);
    expect([ico[22], ico[23]]).toEqual([0, 0]); // 256 is written as 0
    const second = view.getUint32(22 + 12, true);
    expect(pngSize(ico.slice(second))).toEqual({ width: 256, height: 256 });
    expect(ico.length).toBe(6 + 32 + icons[0]!.length + icons[1]!.length);
  });

  test('refuses what is not a PNG', () => {
    expect(() => icoFromPngs([new Uint8Array(30)])).toThrow('Not a PNG image');
  });
});
