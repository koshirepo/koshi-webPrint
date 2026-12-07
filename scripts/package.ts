/**
 * Builds Koshi webPrint for each kind of computer it runs on, in dist/:
 *
 * - koshi-webprint-setup.exe: Windows. The program and its own installer in one, with its icon and
 *   no console window.
 * - koshi-webprint-macos.zip: macOS. An app holding the program for Apple silicon and for Intel,
 *   which runs the one for the Mac it is on.
 * - koshi-webprint-linux-x64.tar.gz and koshi-webprint-linux-arm64.tar.gz: Linux, on Intel or AMD,
 *   and on ARM (a Raspberry Pi, among others). The program in a folder.
 *
 * Run with `bun run package` on any computer with Bun; `bun run package windows` (or macos, or
 * linux) builds just that. Bun fetches what it needs to build for another kind of computer the
 * first time. The builds for Intel and AMD are "baseline": they run on older and cheaper processors
 * too, as many shop counters have.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import manifest from '../package.json' with { type: 'json' };
import { icnsFromPngs } from '../src/icns';
import { tarGz, zip, type ArchiveEntry } from './archive';
import { icoFromPngs } from './ico';

const root = join(import.meta.dir, '..');
const dist = join(root, 'dist');
const icons = join(root, 'assets');
mkdirSync(dist, { recursive: true });
const work = mkdtempSync(join(tmpdir(), 'koshi-webprint-build-'));

/** Deletes the last build, waiting while something (an antivirus, mostly) still has it open. */
async function removeOld(path: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      rmSync(path, { force: true });
      return;
    } catch (error) {
      if (attempt === 10) throw error;
      await Bun.sleep(1000);
    }
  }
}

/** Compiles the program for a Bun target. */
async function compile(target: string, outfile: string, extra: string[] = []): Promise<void> {
  const command = [process.execPath, 'build', join(root, 'src', 'main.ts'), '--compile', '--minify', `--target=${target}`, ...extra, `--outfile=${outfile}`];
  // Writing the icon and version into a Windows program now and then fails with "FailedToCommit",
  // when an antivirus is still reading the file Bun has just written. Another go works.
  for (let attempt = 1; ; attempt++) {
    await removeOld(outfile);
    const build = Bun.spawnSync(command, { stdout: 'inherit', stderr: 'inherit' });
    if (build.exitCode === 0) return;
    if (attempt === 4) throw new Error(`Building for ${target} failed.`);
    console.log('Trying again…');
    await Bun.sleep(1500 * attempt);
  }
}

async function windows(): Promise<void> {
  const icon = join(dist, 'icon.ico');
  writeFileSync(icon, icoFromPngs(['icon-48.png', 'icon-256.png'].map((name) => readFileSync(join(icons, name)))));
  const outfile = join(dist, 'koshi-webprint-setup.exe');
  await compile('bun-windows-x64-baseline', outfile, [
    '--windows-hide-console',
    `--windows-icon=${icon}`,
    '--windows-title=Koshi webPrint',
    '--windows-publisher=KSM',
    `--windows-version=${manifest.version}.0`,
    '--windows-description=Prints from web apps without a print dialog',
  ]);
  console.log(`Built ${outfile}`);
}

/** Whether a macOS program carries a code signature, without which a Mac with Apple silicon will not run it. */
export function hasCodeSignature(program: Uint8Array): boolean {
  const view = new DataView(program.buffer, program.byteOffset, program.byteLength);
  if (view.getUint32(0, true) !== 0xfeedfacf) return false; // a 64-bit Mach-O program
  const commands = view.getUint32(16, true);
  let at = 32;
  for (let index = 0; index < commands; index++) {
    if (view.getUint32(at, true) === 0x1d) return true; // LC_CODE_SIGNATURE
    at += view.getUint32(at + 4, true);
  }
  return false;
}

/** The app's start: the program for the Mac it is on. Finder may add an argument of its own (-psn_…). */
const MAC_LAUNCHER = `#!/bin/sh
# Runs Koshi webPrint for this Mac: the program for Apple silicon, or the one for Intel.
here="$(cd "$(dirname "$0")" && pwd)"
case "$1" in -psn_*) shift ;; esac
if [ "$(uname -m)" = "arm64" ]; then exec "$here/koshi-webprint-arm64" "$@"; fi
exec "$here/koshi-webprint-x64" "$@"
`;

const macInfo = () => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>Koshi webPrint</string>
  <key>CFBundleDisplayName</key><string>Koshi webPrint</string>
  <key>CFBundleIdentifier</key><string>com.koshi.webprint</string>
  <key>CFBundleExecutable</key><string>koshi-webprint</string>
  <key>CFBundleIconFile</key><string>icon</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>${manifest.version}</string>
  <key>CFBundleVersion</key><string>${manifest.version}</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>NSHumanReadableCopyright</key><string>KSM</string>
</dict>
</plist>
`;

async function macos(): Promise<void> {
  const arm = join(work, 'koshi-webprint-arm64');
  const intel = join(work, 'koshi-webprint-x64');
  await compile('bun-darwin-arm64', arm);
  await compile('bun-darwin-x64-baseline', intel);
  const armProgram = readFileSync(arm);
  if (!hasCodeSignature(armProgram)) console.warn('Warning: the program for Apple silicon has no code signature, and Macs with Apple silicon will not run it.');
  const app = 'Koshi webPrint.app/Contents';
  const entries: ArchiveEntry[] = [
    { path: 'Koshi webPrint.app/', mode: 0o755 },
    { path: `${app}/`, mode: 0o755 },
    { path: `${app}/Info.plist`, data: macInfo(), mode: 0o644 },
    { path: `${app}/MacOS/`, mode: 0o755 },
    { path: `${app}/MacOS/koshi-webprint`, data: MAC_LAUNCHER, mode: 0o755 },
    { path: `${app}/MacOS/koshi-webprint-arm64`, data: armProgram, mode: 0o755 },
    { path: `${app}/MacOS/koshi-webprint-x64`, data: readFileSync(intel), mode: 0o755 },
    { path: `${app}/Resources/`, mode: 0o755 },
    { path: `${app}/Resources/icon.icns`, data: icnsFromPngs([{ size: 256, png: readFileSync(join(icons, 'icon-256.png')) }]), mode: 0o644 },
  ];
  const outfile = join(dist, 'koshi-webprint-macos.zip');
  writeFileSync(outfile, zip(entries));
  console.log(`Built ${outfile}`);
}

async function linux(): Promise<void> {
  for (const [arch, target] of [
    ['x64', 'bun-linux-x64-baseline'],
    ['arm64', 'bun-linux-arm64'],
  ] as const) {
    const program = join(work, `koshi-webprint-linux-${arch}`);
    await compile(target, program);
    const outfile = join(dist, `koshi-webprint-linux-${arch}.tar.gz`);
    writeFileSync(
      outfile,
      tarGz([
        { path: 'koshi-webprint/', mode: 0o755 },
        { path: 'koshi-webprint/koshi-webprint', data: readFileSync(program), mode: 0o755 },
      ]),
    );
    console.log(`Built ${outfile}`);
  }
}

const builds = { windows, macos, linux };
const asked = process.argv.slice(2);
const unknown = asked.filter((name) => !(name in builds));
if (unknown.length > 0) {
  console.error(`Build for windows, macos or linux: not ${unknown.join(', ')}.`);
  process.exit(1);
}
try {
  for (const name of asked.length > 0 ? asked : Object.keys(builds)) await builds[name as keyof typeof builds]();
} finally {
  rmSync(work, { recursive: true, force: true });
}
