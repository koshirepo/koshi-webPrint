/**
 * Documents: PDFs, pictures and web pages, printed page by page on a printer Windows knows
 * (`windows-document.ps1`) or CUPS knows (`cups.ts`, on macOS and Linux), or saved in a folder.
 * A web page is first laid out as a PDF by a browser, just as it would print from it: Microsoft
 * Edge, which every Windows computer has, or Google Chrome, Chromium or Brave.
 *
 * The page a web page is laid out on: the size the job asks for, or else the paper the printer is
 * set up with. Scripts in it never run. It is served to the browser from an address of its own,
 * on this computer, for the moment it takes, with a policy that lets pictures, styles and fonts
 * come only from the site that sent it, from https addresses and from the page itself: never from
 * the files on this computer.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { PAPER_SIZES, type PageSettings, type PaperName, type PrintedDocumentJob } from './protocol';
import { PLATFORM, type Platform } from './platform';
import { PrintError, runPowerShell, scriptFile } from './powershell';
import { removeQuietly } from './temp';
import documentScript from './windows-document.ps1' with { type: 'text' };

/** Millimetres. */
export interface Paper {
  width: number;
  height: number;
}
export interface Margins {
  top: number;
  right: number;
  bottom: number;
  left: number;
}
const NO_MARGINS: Margins = { top: 0, right: 0, bottom: 0, left: 0 };

const upright = (paper: Paper): Paper => ({ width: Math.min(paper.width, paper.height), height: Math.max(paper.width, paper.height) });

/** Turned to `orientation`, or as it is when there is none. */
export function turned(paper: Paper, orientation: PageSettings['orientation']): Paper {
  if (!orientation) return { width: paper.width, height: paper.height };
  const tall = upright(paper);
  return orientation === 'landscape' ? { width: tall.height, height: tall.width } : tall;
}

/** The paper a job asks for, turned as it asks; none when it leaves the size to the printer. */
export function paperOf(page: PageSettings): (Paper & { name?: PaperName }) | null {
  if (!page.size) return null;
  if (typeof page.size === 'string') return { name: page.size, ...turned(PAPER_SIZES[page.size], page.orientation) };
  return turned(page.size, page.orientation);
}

export function marginsOf(page: PageSettings): Margins | null {
  if (page.margins === undefined) return null;
  if (typeof page.margins === 'number') return { top: page.margins, right: page.margins, bottom: page.margins, left: page.margins };
  return page.margins;
}

/* --------------------------------- web pages --------------------------------- */

/** How a web page is laid out: on what page, and whether the job said so (else the page's own CSS may). */
export interface HtmlLayout {
  paper: Paper & { name?: PaperName };
  /** The job named the size or the orientation: it overrules the page's own `@page`. */
  given: boolean;
  margins: Margins | null;
}

/** `printerPaper` is the paper the printer is set up with, when the job names no size (A4 without one). */
export function htmlLayout(page: PageSettings, printerPaper: Paper | null): HtmlLayout {
  const margins = marginsOf(page);
  const asked = paperOf(page);
  if (asked) return { paper: asked, given: true, margins };
  const paper = upright(printerPaper ?? PAPER_SIZES.A4);
  if (page.orientation) return { paper: turned(paper, page.orientation), given: true, margins };
  return { paper, given: false, margins };
}

const mm = (value: number) => `${Math.round(value * 100) / 100}mm`;
const attribute = (text: string) => text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

/**
 * The page as it is laid out: what the job asks for comes last, so it overrules the page's own CSS;
 * what the job leaves open comes first, so the page's own CSS may decide it. Backgrounds print, as
 * they show on screen. Addresses in it are read from the sending site, unless it says otherwise.
 */
export function htmlForPrinting(html: string, layout: HtmlLayout, origin: string | null): string {
  const size = `@page { size: ${mm(layout.paper.width)} ${mm(layout.paper.height)}; }`;
  const margins = layout.margins ? `@page { margin: ${mm(layout.margins.top)} ${mm(layout.margins.right)} ${mm(layout.margins.bottom)} ${mm(layout.margins.left)}; }` : '';
  const base = origin && !/<base[\s>]/i.test(html) ? `<base href="${attribute(origin)}/">` : '';
  const first = `${base}<style>html { -webkit-print-color-adjust: exact; print-color-adjust: exact; }${layout.given ? '' : size}</style>`;
  const last = `${layout.given ? size : ''}${margins}`;
  const opened = html.replace(/^(\uFEFF?\s*<!doctype[^>]*>)?/i, (doctype) => `${doctype}${first}`);
  return last ? `${opened}<style>${last}</style>` : opened;
}

/** What a web page may load while it is laid out. */
export function htmlPolicy(origin: string | null): string {
  const site = origin ? ` ${origin}` : '';
  return [`default-src 'none'`, `img-src data: blob: https:${site}`, `style-src 'unsafe-inline' https:${site}`, `font-src data: https:${site}`, `base-uri https:${site}`, `form-action 'none'`].join('; ');
}

/** Where a browser that lays pages out as PDFs may be: Edge or Chrome on Windows, those or Chromium or Brave elsewhere. */
export function browserCandidates(env: Record<string, string | undefined> = process.env, platform: Platform = PLATFORM): string[] {
  if (platform === 'windows') {
    const programs = [env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', env.ProgramFiles ?? 'C:\\Program Files', env.LOCALAPPDATA].filter((folder): folder is string => Boolean(folder));
    return [
      ...programs.map((folder) => join(folder, 'Microsoft', 'Edge', 'Application', 'msedge.exe')),
      ...programs.map((folder) => join(folder, 'Google', 'Chrome', 'Application', 'chrome.exe')),
    ];
  }
  if (platform === 'macos') {
    const apps = ['/Applications', ...(env.HOME ? [posix.join(env.HOME, 'Applications')] : [])];
    const names = ['Google Chrome', 'Microsoft Edge', 'Chromium', 'Brave Browser'];
    return names.flatMap((name) => apps.map((folder) => posix.join(folder, `${name}.app`, 'Contents', 'MacOS', name)));
  }
  const folders = (env.PATH ?? '/usr/local/bin:/usr/bin:/bin:/snap/bin').split(':').filter(Boolean);
  const names = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge', 'microsoft-edge-stable', 'brave-browser'];
  return names.flatMap((name) => folders.map((folder) => posix.join(folder, name)));
}

export function findBrowser(env: Record<string, string | undefined> = process.env, platform: Platform = PLATFORM): string | null {
  return browserCandidates(env, platform).find((path) => existsSync(path)) ?? null;
}

/** Lays a web page out as a PDF in `outFile`, the way the browser prints it. */
export async function htmlToPdf(html: string, outFile: string, origin: string | null, timeoutMs = 60_000): Promise<void> {
  const browser = findBrowser();
  if (!browser) throw new PrintError(PLATFORM === 'windows' ? 'Printing a web page needs Microsoft Edge or Google Chrome on this computer.' : 'Printing a web page needs Google Chrome, Microsoft Edge, Chromium or Brave on this computer.');
  const token = crypto.randomUUID();
  const policy = htmlPolicy(origin);
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: (request) =>
      request.method === 'GET' && new URL(request.url).pathname === `/${token}`
        ? new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': policy, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } })
        : new Response('Not found', { status: 404 }),
  });
  // A profile of its own, thrown away after: none of the person's sign-ins, nothing kept.
  const profile = mkdtempSync(join(tmpdir(), 'koshi-webprint-browser-'));
  try {
    const child = Bun.spawn(
      [
        browser,
        '--headless',
        '--disable-gpu',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-extensions',
        '--disable-sync',
        '--disable-background-networking',
        '--disable-component-update',
        '--mute-audio',
        // Chrome will not run as root (a Linux server, a container) inside its own sandbox.
        ...(process.getuid?.() === 0 ? ['--no-sandbox'] : []),
        `--user-data-dir=${profile}`,
        '--no-pdf-header-footer',
        `--print-to-pdf=${outFile}`,
        `http://127.0.0.1:${server.port}/${token}`,
      ],
      { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore', windowsHide: true },
    );
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);
    await child.exited;
    clearTimeout(timer);
    if (timedOut) throw new PrintError(`The web page took longer than ${Math.round(timeoutMs / 1000)} seconds to lay out. Check that its pictures and styles can be reached.`);
    if (!existsSync(outFile) || statSync(outFile).size === 0) throw new PrintError('The web page could not be laid out for printing.');
  } finally {
    server.stop(true);
    // The browser can hold its profile a moment after it ends.
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        rmSync(profile, { recursive: true, force: true });
        break;
      } catch {
        await Bun.sleep(200);
      }
    }
  }
}

/* ------------------------------ Windows printers ------------------------------ */

/** How a PDF or a picture is printed: what `windows-document.ps1` is given, and what CUPS is told (see `cups.ts`). */
export interface DocumentSettings {
  title: string;
  copies: number;
  type: 'pdf' | 'image';
  /** Null: the paper the printer is set up with. */
  paper: (Paper & { name?: PaperName }) | null;
  orientation: 'auto' | 'portrait' | 'landscape';
  margins: Margins;
  scale: 'shrink' | 'fit' | 'actual';
  color: 'color' | 'mono' | null;
  duplex: 'one-sided' | 'long-edge' | 'short-edge' | null;
}

/** How a PDF or a picture is printed: as the job asks, else smaller to fit when it is larger than the paper. */
export function fileJob(job: PrintedDocumentJob, type: 'pdf' | 'image'): DocumentSettings {
  const { page } = job;
  return {
    title: job.title,
    copies: job.copies,
    type,
    paper: paperOf(page),
    orientation: page.orientation ?? 'auto',
    margins: marginsOf(page) ?? NO_MARGINS,
    scale: page.scale ?? 'shrink',
    color: page.color ?? null,
    duplex: page.duplex ?? null,
  };
}

/** How a web page, once laid out as a PDF, is printed: on the paper it was laid out for, at its own size. */
export function laidOutJob(job: PrintedDocumentJob, layout: HtmlLayout): DocumentSettings {
  return { ...fileJob(job, 'pdf'), paper: layout.given ? layout.paper : null, orientation: 'auto', margins: NO_MARGINS, scale: job.page.scale ?? 'actual' };
}

export interface PrinterDescription {
  name: string;
  paper: Paper & { name: string };
  color: boolean;
  duplex: boolean;
}

const described = new Map<string, { at: number; description: Promise<PrinterDescription> }>();

/** The printer's paper and what it can do, from its driver. Asked again after a minute. */
export function describePrinter(printerName?: string): Promise<PrinterDescription> {
  const key = printerName ?? '';
  const known = described.get(key);
  if (known && Date.now() - known.at < 60_000) return known.description;
  const description = runPowerShell(['-File', scriptFile('windows-document.ps1', documentScript), '-Describe', ...(printerName ? ['-Printer', printerName] : [])], 30_000).then(
    (out) => JSON.parse(out) as PrinterDescription,
  );
  described.set(key, { at: Date.now(), description });
  description.catch(() => described.delete(key));
  return description;
}

/**
 * Prints a document on a printer Windows knows, without a dialog. `outFile` is for trying it out
 * with a printer that writes files, such as Microsoft Print to PDF.
 */
export async function printDocumentOnWindows(job: PrintedDocumentJob, printerName: string | undefined, origin: string | null, outFile?: string): Promise<void> {
  const folder = mkdtempSync(join(tmpdir(), 'koshi-webprint-doc-'));
  try {
    let file: string;
    let settings: DocumentSettings;
    if (job.document.type === 'html') {
      const askedSize = job.page.size !== undefined;
      const layout = htmlLayout(job.page, askedSize ? null : (await describePrinter(printerName)).paper);
      file = join(folder, 'page.pdf');
      await htmlToPdf(htmlForPrinting(job.document.html, layout, origin), file, origin);
      settings = laidOutJob(job, layout);
    } else {
      file = join(folder, job.document.type === 'pdf' ? 'document.pdf' : 'picture');
      writeFileSync(file, job.document.data);
      settings = fileJob(job, job.document.type);
    }
    const jobFile = join(folder, 'job.json');
    writeFileSync(jobFile, JSON.stringify(settings));
    await runPowerShell(
      ['-File', scriptFile('windows-document.ps1', documentScript), '-Job', jobFile, '-Document', file, ...(printerName ? ['-Printer', printerName] : []), ...(outFile ? ['-OutFile', outFile] : [])],
      5 * 60_000,
    );
  } finally {
    removeQuietly(folder);
  }
}

/* ----------------------------------- folder ----------------------------------- */

/** Saves a document in a folder, a web page laid out as a PDF. Returns the file. */
export async function saveDocumentToFolder(job: PrintedDocumentJob, folder: string, origin: string | null): Promise<string> {
  mkdirSync(folder, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const what = job.title.replace(/[^\w.-]+/g, '-').slice(0, 60);
  const name = `${stamp}-${Math.random().toString(36).slice(2, 6)}-${what}`;
  const { document } = job;
  if (document.type === 'html') {
    const file = join(folder, `${name}.pdf`);
    await htmlToPdf(htmlForPrinting(document.html, htmlLayout(job.page, null), origin), file, origin);
    return file;
  }
  const extension = document.type === 'pdf' ? 'pdf' : document.data[0] === 0x89 ? 'png' : 'jpg';
  const file = join(folder, `${name}.${extension}`);
  writeFileSync(file, document.data);
  return file;
}

/* ---------------------------------- test page ---------------------------------- */

/** A page to check a printer for documents with: colours, greys, text sizes, and where the edges fall. */
export function testPageHtml(printerName: string, printedAt: string): string {
  const swatch = (colour: string, label: string) => `<div class="swatch"><span style="background:${colour}"></span>${label}</div>`;
  const greys = [0, 20, 40, 60, 80].map((level) => `<span style="background:hsl(0 0% ${level}%)"></span>`).join('');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Test page</title><style>
@page { margin: 12mm; }
body { margin: 0; font: 11pt/1.45 "Segoe UI", system-ui, sans-serif; color: #1d232a; }
.frame { border: 0.6mm solid #0f6b5c; border-radius: 4mm; padding: 9mm 10mm; }
h1 { margin: 0; font-size: 24pt; color: #0f6b5c; }
.kicker { margin: 0 0 6mm; font-size: 13pt; letter-spacing: 0.2em; text-transform: uppercase; color: #5d6874; }
.swatches { display: flex; gap: 4mm; margin: 6mm 0; }
.swatch { font-size: 8pt; text-align: center; color: #5d6874; }
.swatch span { display: block; width: 18mm; height: 12mm; border-radius: 2mm; margin-bottom: 1mm; }
.greys { display: flex; height: 6mm; margin: 0 0 6mm; border: 0.2mm solid #5d6874; }
.greys span { flex: 1; }
.sizes p { margin: 1mm 0; }
.foot { margin-top: 6mm; padding-top: 3mm; border-top: 0.2mm solid #d9dee3; font-size: 9pt; color: #5d6874; }
</style></head><body><div class="frame">
<h1>Koshi webPrint</h1>
<p class="kicker">Test page</p>
<p>PDFs, pictures and web pages print like this on <strong>${attribute(printerName)}</strong>. The green frame keeps 12 mm from the edges of the paper: if a side of it is missing, the printer cannot print that close to the edge.</p>
<div class="swatches">${swatch('#00a3e0', 'Cyan')}${swatch('#d6007e', 'Magenta')}${swatch('#ffd100', 'Yellow')}${swatch('#000', 'Black')}${swatch('#0f6b5c', 'Green')}</div>
<div class="greys">${greys}</div>
<div class="sizes"><p style="font-size:8pt">8 pt: the quick brown fox jumps over the lazy dog.</p><p style="font-size:11pt">11 pt: the quick brown fox jumps over the lazy dog.</p><p style="font-size:16pt">16 pt: the quick brown fox jumps over the lazy dog.</p></div>
<p class="foot">Printed ${attribute(printedAt)}.</p>
</div></body></html>`;
}
