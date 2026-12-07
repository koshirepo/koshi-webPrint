/**
 * Draws the app's icons from assets/logo.svg: assets/icon-48.png and assets/icon-256.png, which
 * scripts/package.ts makes the program's Windows icon of. Run it after changing the logo:
 *
 *   bun scripts/icons.ts
 *
 * Microsoft Edge, which every Windows has, draws them: no image library needed.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pngSize } from './ico';

const assets = join(import.meta.dir, '..', 'assets');
const logo = readFileSync(join(assets, 'logo.svg'), 'utf8');

const edge = ['ProgramFiles(x86)', 'ProgramFiles']
  .map((name) => join(process.env[name] ?? '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'))
  .find((path) => existsSync(path));
if (!edge) throw new Error('Microsoft Edge was not found: it draws the icons.');

const folder = mkdtempSync(join(tmpdir(), 'koshi-webprint-icons-'));
try {
  for (const size of [48, 256]) {
    const page = join(folder, `icon-${size}.html`);
    const out = join(assets, `icon-${size}.png`);
    writeFileSync(page, `<!doctype html><style>html,body{margin:0;background:transparent}svg{display:block;width:${size}px;height:${size}px}</style>${logo}`);
    rmSync(out, { force: true });
    const run = Bun.spawnSync([
      edge,
      '--headless',
      '--disable-gpu',
      '--hide-scrollbars',
      '--default-background-color=00000000',
      `--user-data-dir=${join(folder, 'profile')}`,
      `--window-size=${size},${size}`,
      `--screenshot=${out}`,
      `file:///${page.replace(/\\/g, '/')}`,
    ]);
    if (!existsSync(out)) throw new Error(`Edge did not draw icon-${size}.png (${run.stderr.toString().trim()})`);
    const drawn = pngSize(readFileSync(out));
    if (drawn.width !== size || drawn.height !== size) throw new Error(`icon-${size}.png came out ${drawn.width}x${drawn.height}`);
    console.log(`Drew ${out}`);
  }
} finally {
  rmSync(folder, { recursive: true, force: true });
}
