/**
 * Publishes the built installer as a GitHub release of this repository, tagged with the version
 * (`v0.3.0`). Web apps link to the latest one, whose address never changes:
 * https://github.com/<owner>/print-companion/releases/latest/download/print-companion-setup.exe
 *
 * Run `bun run package` first. Needs the GitHub CLI, signed in (`gh auth login`). Run again for the
 * same version, it replaces the file on that release.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import manifest from '../package.json' with { type: 'json' };

const NAME = 'print-companion-setup.exe';
const tag = `v${manifest.version}`;

const root = join(import.meta.dir, '..');
const file = join(root, 'dist', NAME);
if (!existsSync(file)) {
  console.error(`${file} is not built yet: run "bun run package" first.`);
  process.exit(1);
}

const title = `Print Companion ${manifest.version}`;
const notes = [
  `${title}, for Windows.`,
  '',
  'Opened on a computer, it installs itself for that Windows user, with no administrator, and opens its settings page. Web apps connect to it from their own pages; see README.md and PROTOCOL.md.',
].join('\n');

function gh(args: string[]): number {
  return Bun.spawnSync(['gh', ...args], { cwd: root, stdout: 'inherit', stderr: 'inherit' }).exitCode ?? 1;
}

const exists = Bun.spawnSync(['gh', 'release', 'view', tag, '--json', 'tagName'], { cwd: root, stdout: 'ignore', stderr: 'ignore' }).exitCode === 0;
const code = exists ? gh(['release', 'upload', tag, file, '--clobber']) : gh(['release', 'create', tag, file, '--title', title, '--notes', notes]);
if (code !== 0) process.exit(code);
console.log(`${title} is released as ${tag}.`);
