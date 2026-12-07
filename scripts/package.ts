/**
 * Builds dist/print-companion-setup.exe: the companion and its own installer in one program, with
 * its icon (assets/) and no console window. Run with `bun run package` on any computer with Bun.
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import manifest from '../package.json' with { type: 'json' };
import { icoFromPngs } from './ico';

const root = join(import.meta.dir, '..');
const dist = join(root, 'dist');
const icons = join(root, 'assets');
mkdirSync(dist, { recursive: true });

const icon = join(dist, 'icon.ico');
writeFileSync(icon, icoFromPngs(['icon-48.png', 'icon-256.png'].map((name) => readFileSync(join(icons, name)))));

const outfile = join(dist, 'print-companion-setup.exe');
const command = [
  process.execPath,
  'build',
  join(root, 'src', 'main.ts'),
  '--compile',
  '--minify',
  '--target=bun-windows-x64',
  '--windows-hide-console',
  `--windows-icon=${icon}`,
  '--windows-title=Print Companion',
  '--windows-publisher=KSM',
  `--windows-version=${manifest.version}.0`,
  '--windows-description=Prints from web apps without a print dialog',
  `--outfile=${outfile}`,
];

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

// Writing the icon and version into the new program now and then fails with "FailedToCommit",
// when an antivirus is still reading the file Bun has just written. Another go works.
for (let attempt = 1; ; attempt++) {
  await removeOld(outfile);
  const build = Bun.spawnSync(command, { stdout: 'inherit', stderr: 'inherit' });
  if (build.exitCode === 0) break;
  if (attempt === 4) process.exit(build.exitCode ?? 1);
  console.log('Trying again…');
  await Bun.sleep(1500 * attempt);
}
console.log(`Built ${outfile}`);
