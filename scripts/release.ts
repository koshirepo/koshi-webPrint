/**
 * Publishes the built programs as a GitHub release of this repository, tagged with the version
 * (`v0.7.0`). Web apps link to the latest ones, whose addresses never change:
 * https://github.com/<owner>/koshi-webprint/releases/latest/download/koshi-webprint-setup.exe
 * (and koshi-webprint-macos.zip, koshi-webprint-linux-x64.tar.gz, koshi-webprint-linux-arm64.tar.gz).
 *
 * Run `bun run package` first. Needs the GitHub CLI, signed in (`gh auth login`). Run again for the
 * same version, it replaces the files on that release.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import manifest from '../package.json' with { type: 'json' };

const NAMES = ['koshi-webprint-setup.exe', 'koshi-webprint-macos.zip', 'koshi-webprint-linux-x64.tar.gz', 'koshi-webprint-linux-arm64.tar.gz'];
const tag = `v${manifest.version}`;

const root = join(import.meta.dir, '..');
const files = NAMES.map((name) => join(root, 'dist', name));
const missing = files.filter((file) => !existsSync(file));
if (missing.length > 0) {
  console.error(`Not built yet: ${missing.join(', ')}. Run "bun run package" first.`);
  process.exit(1);
}

const title = `Koshi webPrint ${manifest.version}`;
const notes = [
  `${title}: prints from web apps with no print dialog.`,
  '',
  '- **Windows** (10 and 11): koshi-webprint-setup.exe. Opened, it installs itself for that Windows user, with no administrator, and opens its settings page.',
  '- **macOS** (13 Ventura and later, Apple silicon and Intel): koshi-webprint-macos.zip. Unzip it and open Koshi webPrint. The app is not signed by Apple yet: the first time, macOS refuses it; open System Settings > Privacy & Security and choose Open Anyway.',
  '- **Linux** (with CUPS): koshi-webprint-linux-x64.tar.gz for Intel and AMD, koshi-webprint-linux-arm64.tar.gz for ARM. Unpack it and run `./koshi-webprint/koshi-webprint`.',
  '',
  'Web apps connect to it from their own pages; see README.md and PROTOCOL.md.',
].join('\n');

function gh(args: string[]): number {
  return Bun.spawnSync(['gh', ...args], { cwd: root, stdout: 'inherit', stderr: 'inherit' }).exitCode ?? 1;
}

const exists = Bun.spawnSync(['gh', 'release', 'view', tag, '--json', 'tagName'], { cwd: root, stdout: 'ignore', stderr: 'ignore' }).exitCode === 0;
const code = exists ? gh(['release', 'upload', tag, ...files, '--clobber']) : gh(['release', 'create', tag, ...files, '--title', title, '--notes', notes]);
if (code !== 0) process.exit(code);
console.log(`${title} is released as ${tag}.`);
