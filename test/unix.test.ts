import { describe, expect, test } from 'bun:test';
import { inflateRawSync, gunzipSync } from 'node:zlib';
import { downloadUrl, DOWNLOAD_URLS } from '../client/koshi-webprint';
import { tarGz, zip } from '../scripts/archive';
import { appFolder, defaultConfigPath } from '../src/config';
import { browserCandidates } from '../src/documents';
import { icnsFromPngs } from '../src/icns';
import { installPlaces } from '../src/install';
import { commandLine, desktopEntry, desktopQuote, launchAgentPlist, settingsApp, shQuote, unixPlaces } from '../src/install-unix';

const mac = { HOME: '/Users/asha' };
const linux = { HOME: '/home/asha' };
const slashes = (path: string) => path.replace(/\\/g, '/');

describe('where it installs on macOS and Linux', () => {
  test('macOS: Application Support, a LaunchAgent, and an app in Applications', () => {
    expect(installPlaces(mac, undefined, 'macos')).toEqual({
      name: 'Koshi webPrint',
      uninstallId: 'com.koshi.webprint',
      programDir: '/Users/asha/Library/Application Support/Koshi webPrint',
      exe: '/Users/asha/Library/Application Support/Koshi webPrint/koshi-webprint',
      shortcut: '/Users/asha/Applications/Koshi webPrint.app',
      registryRoot: '',
      autostart: '/Users/asha/Library/LaunchAgents/com.koshi.webprint.plist',
    });
  });

  test('Linux: ~/.local/share, an autostart entry, and an entry in the menu', () => {
    expect(unixPlaces(linux, 'linux')).toEqual({
      name: 'Koshi webPrint',
      uninstallId: 'koshi-webprint',
      programDir: '/home/asha/.local/share/koshi-webprint',
      exe: '/home/asha/.local/share/koshi-webprint/koshi-webprint',
      shortcut: '/home/asha/.local/share/applications/koshi-webprint.desktop',
      registryRoot: '',
      autostart: '/home/asha/.config/autostart/koshi-webprint.desktop',
      icon: '/home/asha/.local/share/koshi-webprint/koshi-webprint.png',
    });
    expect(unixPlaces({ ...linux, XDG_DATA_HOME: '/data', XDG_CONFIG_HOME: '/conf' }, 'linux').autostart).toBe('/conf/autostart/koshi-webprint.desktop');
  });

  test('a sandbox keeps a trial install in one folder', () => {
    const places = unixPlaces({ ...mac, KOSHI_WEBPRINT_SANDBOX: '/tmp/trial' }, 'macos');
    expect(places.exe).toBe('/tmp/trial/Programs/Koshi webPrint/koshi-webprint');
    expect(places.autostart).toBe('/tmp/trial/LaunchAgents/com.koshi.webprint.plist');
  });

  test('the setup is kept in Application Support on macOS, among the settings on Linux', () => {
    expect(slashes(defaultConfigPath(mac, 'macos'))).toBe('/Users/asha/Library/Application Support/Koshi webPrint/koshi-webprint.json');
    expect(slashes(defaultConfigPath(linux, 'linux'))).toBe('/home/asha/.config/koshi-webprint/koshi-webprint.json');
    expect(slashes(appFolder('Koshi webPrint', 'koshi-webprint', { ...linux, XDG_CONFIG_HOME: '/conf' }, 'linux'))).toBe('/conf/koshi-webprint');
  });
});

describe('what it writes there', () => {
  const places = unixPlaces(mac, 'macos');

  test('the LaunchAgent runs the program at sign-in, in the person’s own session', () => {
    const plist = launchAgentPlist(places, '/Users/asha/My <setup>.json');
    expect(plist).toContain('<string>com.koshi.webprint</string>');
    expect(plist).toContain('<string>/Users/asha/Library/Application Support/Koshi webPrint/koshi-webprint</string>\n    <string>run</string>\n    <string>--config</string>');
    expect(plist).toContain('My &#60;setup&#62;.json');
    expect(plist).toContain('<key>RunAtLoad</key>\n  <true/>');
    expect(plist).toContain('<string>Aqua</string>');
  });

  test('the app in Applications opens the settings page, with its icon', () => {
    const files = settingsApp(places, null, '0.6.0', new Uint8Array([1, 2, 3]));
    expect(Object.keys(files)).toEqual(['Contents/Info.plist', 'Contents/MacOS/Koshi webPrint', 'Contents/Resources/icon.icns']);
    expect(files['Contents/MacOS/Koshi webPrint']).toEqual({ data: "#!/bin/sh\nexec '/Users/asha/Library/Application Support/Koshi webPrint/koshi-webprint' 'settings'\n", mode: 0o755 });
    expect(String(files['Contents/Info.plist']!.data)).toContain('<key>CFBundleExecutable</key><string>Koshi webPrint</string>');
  });

  test('Linux’s entries run it at sign-in, and open the settings from the menu', () => {
    const where = unixPlaces(linux, 'linux');
    const autostart = desktopEntry(where, 'autostart', null);
    expect(autostart).toContain('Exec=/home/asha/.local/share/koshi-webprint/koshi-webprint run\n');
    expect(autostart).toContain('X-GNOME-Autostart-enabled=true');
    const menu = desktopEntry(where, 'menu', '/home/asha/My setup.json');
    expect(menu).toContain('Exec=/home/asha/.local/share/koshi-webprint/koshi-webprint settings --config "/home/asha/My setup.json"\n');
    expect(menu).toContain('Icon=/home/asha/.local/share/koshi-webprint/koshi-webprint.png');
  });

  test('arguments are quoted so no name can change a command', () => {
    expect(shQuote("it's")).toBe(`'it'\\''s'`);
    expect(desktopQuote('a "b" $c %d')).toBe('"a \\"b\\" \\$c %%d"');
    expect(desktopQuote('/plain/path')).toBe('/plain/path');
    expect(commandLine('/p/kw', 'run', null)).toEqual(['/p/kw', 'run']);
  });

  test('the icon is a macOS icon of the PNG', () => {
    const icns = icnsFromPngs([{ size: 256, png: new Uint8Array([9, 8, 7]) }]);
    expect(Buffer.from(icns.slice(0, 4)).toString()).toBe('icns');
    expect(new DataView(icns.buffer).getUint32(4)).toBe(19);
    expect(Buffer.from(icns.slice(8, 12)).toString()).toBe('ic08');
    expect([...icns.slice(16)]).toEqual([9, 8, 7]);
    expect(() => icnsFromPngs([{ size: 48, png: new Uint8Array(1) }])).toThrow('no place');
  });
});

describe('the archives the programs come in', () => {
  const program = new Uint8Array(Buffer.from('#!/bin/sh\necho hello\n'.repeat(50)));

  test('a tar.gz keeps the program runnable', () => {
    const tar = gunzipSync(tarGz([{ path: 'koshi-webprint/', mode: 0o755 }, { path: 'koshi-webprint/koshi-webprint', data: program, mode: 0o755 }], 0));
    const header = (at: number) => Buffer.from(tar.subarray(at, at + 512));
    const field = (at: number, from: number, length: number) => header(at).toString('latin1', from, from + length).replace(/\0.*$/s, '');
    expect(field(0, 0, 100)).toBe('koshi-webprint/');
    expect(field(0, 156, 1)).toBe('5');
    expect(field(512, 0, 100)).toBe('koshi-webprint/koshi-webprint');
    expect(field(512, 100, 8)).toBe('0000755');
    expect(parseInt(field(512, 124, 12), 8)).toBe(program.length);
    expect(field(512, 257, 6)).toBe('ustar');
    const sum = [...header(512)].reduce((total, byte, index) => total + (index >= 148 && index < 156 ? 32 : byte), 0);
    expect(parseInt(field(512, 148, 7), 8)).toBe(sum);
    expect(Buffer.from(tar.subarray(1024, 1024 + program.length)).equals(Buffer.from(program))).toBe(true);
  });

  test('a zip keeps the program runnable, squeezed', () => {
    const archive = Buffer.from(zip([{ path: 'App.app/', mode: 0o755 }, { path: 'App.app/run', data: program, mode: 0o755 }]));
    const end = archive.length - 22;
    expect(archive.readUInt32LE(end)).toBe(0x06054b50);
    expect(archive.readUInt16LE(end + 10)).toBe(2);
    let at = archive.readUInt32LE(end + 16);
    const records: { name: string; mode: number; offset: number; size: number; method: number }[] = [];
    for (let index = 0; index < 2; index++) {
      const nameLength = archive.readUInt16LE(at + 28);
      records.push({ name: archive.toString('utf8', at + 46, at + 46 + nameLength), mode: archive.readUInt32LE(at + 38) >>> 16, offset: archive.readUInt32LE(at + 42), size: archive.readUInt32LE(at + 20), method: archive.readUInt16LE(at + 10) });
      at += 46 + nameLength;
    }
    expect(records.map((one) => [one.name, (one.mode & 0o777).toString(8)])).toEqual([
      ['App.app/', '755'],
      ['App.app/run', '755'],
    ]);
    const file = records[1]!;
    expect(file.method).toBe(8);
    const dataAt = file.offset + 30 + archive.readUInt16LE(file.offset + 26);
    expect(inflateRawSync(archive.subarray(dataAt, dataAt + file.size)).equals(Buffer.from(program))).toBe(true);
    expect(archive.readUInt32LE(file.offset + 14)).toBe(Bun.hash.crc32(program));
  });
});

describe('the download for the computer a page runs on', () => {
  test('a Mac, Linux on Intel or ARM, Windows', () => {
    expect(downloadUrl({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', platform: 'MacIntel', maxTouchPoints: 0 })).toBe(DOWNLOAD_URLS.macos);
    expect(downloadUrl({ userAgent: 'Mozilla/5.0', userAgentData: { platform: 'macOS' } })).toBe(DOWNLOAD_URLS.macos);
    expect(downloadUrl({ userAgent: 'Mozilla/5.0 (X11; Linux x86_64)', platform: 'Linux x86_64' })).toBe(DOWNLOAD_URLS.linux);
    expect(downloadUrl({ userAgent: 'Mozilla/5.0 (X11; Linux aarch64)', platform: 'Linux aarch64' })).toBe(DOWNLOAD_URLS['linux-arm64']);
    expect(downloadUrl({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', platform: 'Win32' })).toBe(DOWNLOAD_URLS.windows);
    expect(downloadUrl(undefined)).toBe(DOWNLOAD_URLS.windows);
  });

  test('none on a phone, an iPad or a Chromebook', () => {
    expect(downloadUrl({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)', platform: 'iPhone' })).toBeNull();
    expect(downloadUrl({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', platform: 'MacIntel', maxTouchPoints: 5 })).toBeNull();
    expect(downloadUrl({ userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 9)', platform: 'Linux armv81' })).toBeNull();
    expect(downloadUrl({ userAgent: 'Mozilla/5.0 (X11; CrOS x86_64 16000.0.0)', platform: 'Linux x86_64' })).toBeNull();
  });
});

describe('the browser that lays web pages out on macOS and Linux', () => {
  test('Chrome, Edge, Chromium or Brave, where each system puts them', () => {
    expect(browserCandidates(mac, 'macos')).toContain('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
    expect(browserCandidates(mac, 'macos')).toContain('/Users/asha/Applications/Chromium.app/Contents/MacOS/Chromium');
    const onLinux = browserCandidates({ PATH: '/usr/bin:/snap/bin' }, 'linux');
    expect(onLinux).toContain('/usr/bin/google-chrome');
    expect(onLinux).toContain('/snap/bin/chromium');
  });
});
