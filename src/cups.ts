/**
 * Printing on macOS and Linux, through CUPS, which both print with: `lp` sends a file to a printer,
 * `lpstat` says which printers there are and how they are, `lpoptions` what paper they are set up
 * with. CUPS turns PDFs and pictures into what each printer takes, with its driver; a job with
 * `raw` is sent past the driver as it is, the way Windows sends a RAW job.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { conditionOf } from './condition';
import { fileJob, htmlForPrinting, htmlLayout, htmlToPdf, laidOutJob, type DocumentSettings, type Paper } from './documents';
import { receiptPdf } from './pdf';
import { PrintError } from './powershell';
import { PAPER_SIZES, type PaperName, type PrintedDocumentJob, type PrintedJob, type PrintedRawJob, type PrinterCondition, type PrinterProblem } from './protocol';
import { firstLine, runOk, runProgram } from './run';

const MISSING = 'CUPS, which prints on macOS and Linux, is not on this computer (its lp and lpstat commands were not found). On Linux, install the cups-client package.';

/* ------------------------------------ printers ------------------------------------ */

/** The printers `lpstat -e` (or, from an older CUPS, `lpstat -a`) lists, one to a line. */
export function parseDestinations(out: string, fromAccepting = false): string[] {
  return out
    .split(/\r?\n/)
    .map((line) => (fromAccepting ? (line.split(/\s+/)[0] ?? '') : line.trim()))
    .filter((name) => name && !name.startsWith('lpstat:'));
}

/** The default printer, from `lpstat -d`; null when there is none. */
export function parseDefault(out: string): string | null {
  const match = /system default destination:\s*(.+)$/m.exec(out);
  return match?.[1]?.trim() || null;
}

export async function defaultPrinter(): Promise<string | null> {
  const { out } = await runProgram(['lpstat', '-d'], { missing: MISSING });
  return parseDefault(out);
}

/** The printers CUPS knows on this computer, the default one marked. */
export async function cupsPrinters(): Promise<{ name: string; isDefault: boolean }[]> {
  let listed = await runProgram(['lpstat', '-e'], { missing: MISSING });
  let names: string[];
  if (listed.code !== 0 && /unknown option/i.test(listed.err)) {
    listed = await runProgram(['lpstat', '-a'], { missing: MISSING });
    names = parseDestinations(listed.out, true);
  } else names = parseDestinations(listed.out);
  if (listed.code !== 0 && !/no destinations/i.test(listed.err + listed.out)) throw new PrintError(firstLine(listed.err) || 'CUPS did not say which printers this computer has.');
  const isDefault = await defaultPrinter().catch(() => null);
  return names.map((name) => ({ name, isDefault: name === isDefault }));
}

/* -------------------------------------- paper -------------------------------------- */

/** Millimetres from a PWG name such as `iso_a4_210x297mm` or `na_letter_8.5x11in`, or a size CUPS calls by name. */
export function paperFromMedia(media: string): Paper | null {
  const first = media.split(',')[0]?.trim() ?? '';
  const sized = /_(\d+(?:\.\d+)?)x(\d+(?:\.\d+)?)(mm|in)$/.exec(first);
  if (sized) {
    const unit = sized[3] === 'in' ? 25.4 : 1;
    const mm = (value: string | undefined) => Math.round(Number(value) * unit * 10) / 10;
    return { width: mm(sized[1]), height: mm(sized[2]) };
  }
  const named = Object.keys(PAPER_SIZES).find((name) => name.toLowerCase() === first.toLowerCase()) as PaperName | undefined;
  return named ? { ...PAPER_SIZES[named] } : null;
}

/** The paper in what `lpoptions` says of a printer: its `media`, or else its `PageSize`. */
export function paperFromOptions(out: string): Paper | null {
  for (const key of ['media', 'PageSize']) {
    const match = new RegExp(`(?:^|\\s)${key}=('[^']*'|\\S+)`).exec(out);
    const paper = match ? paperFromMedia(match[1]!.replace(/^'|'$/g, '')) : null;
    if (paper) return paper;
  }
  return null;
}

const papers = new Map<string, { at: number; paper: Promise<Paper | null> }>();

/** The paper a printer is set up with, when CUPS says. Asked again after a minute. */
export function cupsPaper(printerName?: string): Promise<Paper | null> {
  const key = printerName ?? '';
  const known = papers.get(key);
  if (known && Date.now() - known.at < 60_000) return known.paper;
  const paper = runProgram(['lpoptions', ...(printerName ? ['-p', printerName] : [])], { missing: MISSING })
    .then(({ out, code }) => (code === 0 ? paperFromOptions(out) : null))
    .catch(() => null);
  papers.set(key, { at: Date.now(), paper });
  return paper;
}

/* ------------------------------------- printing ------------------------------------- */

export interface LpJob {
  /** None: the default printer. */
  printer?: string;
  title: string;
  copies: number;
  /** Sent past the printer's driver, as it is. */
  raw?: boolean;
  /** `name=value` options. */
  options?: string[];
}

/** The `lp` command that prints `file` as `job` says. */
export function lpCommand(file: string, job: LpJob): string[] {
  return [
    'lp',
    ...(job.printer ? ['-d', job.printer] : []),
    '-t',
    job.title,
    '-n',
    String(job.copies),
    ...(job.raw ? ['-o', 'raw'] : []),
    ...(job.options ?? []).flatMap((option) => ['-o', option]),
    file,
  ];
}

const upright = (paper: Paper): Paper => ({ width: Math.min(paper.width, paper.height), height: Math.max(paper.width, paper.height) });
const round = (value: number) => Math.round(value * 100) / 100;

/** The size as CUPS names it: A4, Letter, or one of its own in millimetres. */
export function mediaName(paper: Paper & { name?: PaperName }): string {
  if (paper.name) return paper.name;
  const { width, height } = upright(paper);
  return `Custom.${round(width)}x${round(height)}mm`;
}

const POINTS_PER_MM = 72 / 25.4;

/** CUPS's options for a document printed as `settings` says. */
export function lpOptions(settings: DocumentSettings): string[] {
  const options: string[] = [];
  if (settings.paper) options.push(`media=${mediaName(settings.paper)}`);
  if (settings.orientation === 'portrait') options.push('orientation-requested=3');
  if (settings.orientation === 'landscape') options.push('orientation-requested=4');
  if (settings.type === 'image') {
    const { top, right, bottom, left } = settings.margins;
    if (top || right || bottom || left) {
      options.push(...Object.entries({ top, right, bottom, left }).map(([side, mm]) => `page-${side}=${Math.round(mm * POINTS_PER_MM)}`));
    }
  }
  options.push(...{ shrink: ['print-scaling=auto-fit'], fit: ['print-scaling=fit', 'fit-to-page'], actual: ['print-scaling=none'] }[settings.scale]);
  if (settings.color === 'mono') options.push('print-color-mode=monochrome', 'ColorModel=Gray');
  if (settings.color === 'color') options.push('print-color-mode=color');
  if (settings.duplex) options.push(`sides=${{ 'one-sided': 'one-sided', 'long-edge': 'two-sided-long-edge', 'short-edge': 'two-sided-short-edge' }[settings.duplex]}`);
  return options;
}

/** What CUPS said when it did not take a job, in words the person can act on. */
export function lpFailure(said: string, printer: string | undefined): string {
  if (/no default destination/i.test(said)) return 'This computer has no default printer.';
  if (/does not exist|unknown destination|invalid destination/i.test(said)) return `There is no printer called '${printer}' on this computer.`;
  if (/not accepting/i.test(said)) return `${printer ?? 'The printer'} is not taking jobs: it is set to reject them in the printer settings.`;
  return firstLine(said) || 'Printing stopped unexpectedly.';
}

/** Hands a file to CUPS. Done once CUPS has it: it prints it in turn. */
export async function lpPrint(file: string, job: LpJob): Promise<void> {
  const { out, err, code } = await runProgram(lpCommand(file, job), { timeoutMs: 60_000, missing: MISSING });
  if (code !== 0) throw new PrintError(lpFailure(err || out, job.printer));
}

async function withFile<T>(name: string, bytes: Uint8Array, use: (file: string) => Promise<T>): Promise<T> {
  const folder = mkdtempSync(join(tmpdir(), 'koshi-webprint-cups-'));
  try {
    const file = join(folder, name);
    writeFileSync(file, bytes);
    return await use(file);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/** A job laid out as lines, on a printer that takes it through its driver: as a PDF, on the paper it is set up with. */
export async function printOnCups(job: PrintedJob, printerName?: string): Promise<void> {
  const pdf = receiptPdf(job.lines, await cupsPaper(printerName), job.title);
  await withFile('receipt.pdf', pdf, (file) => lpPrint(file, { printer: printerName, title: job.title, copies: job.copies, options: ['print-scaling=none'] }));
}

/** A printer's own commands, past its driver, every copy. */
export async function printRawOnCups(job: PrintedRawJob, printerName?: string): Promise<void> {
  await withFile('commands.bin', job.raw.bytes, (file) => lpPrint(file, { printer: printerName, title: job.title, copies: job.copies, raw: true }));
}

/** A PDF, a picture or a web page (laid out as a PDF first), with the job's page options. */
export async function printDocumentOnCups(job: PrintedDocumentJob, printerName: string | undefined, origin: string | null): Promise<void> {
  const folder = mkdtempSync(join(tmpdir(), 'koshi-webprint-doc-'));
  try {
    let file: string;
    let settings: DocumentSettings;
    if (job.document.type === 'html') {
      const layout = htmlLayout(job.page, job.page.size !== undefined ? null : await cupsPaper(printerName));
      file = join(folder, 'page.pdf');
      await htmlToPdf(htmlForPrinting(job.document.html, layout, origin), file, origin);
      settings = laidOutJob(job, layout);
    } else {
      file = join(folder, job.document.type === 'pdf' ? 'document.pdf' : 'picture');
      writeFileSync(file, job.document.data);
      settings = fileJob(job, job.document.type);
    }
    await lpPrint(file, { printer: printerName, title: job.title, copies: job.copies, options: lpOptions(settings) });
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/* ------------------------------------ condition ------------------------------------ */

/** IPP's printer-state-reasons, as CUPS lists them, without their -error, -warning or -report. */
const REASONS: Record<string, PrinterProblem> = {
  'media-empty': 'paper-out',
  'media-needed': 'paper-out',
  'media-jam': 'paper-jam',
  'media-low': 'paper-low',
  'cover-open': 'cover-open',
  'door-open': 'cover-open',
  'interlock-open': 'cover-open',
  'marker-supply-empty': 'ink-out',
  'toner-empty': 'ink-out',
  'marker-supply-low': 'ink-low',
  'toner-low': 'ink-low',
  'output-area-full': 'output-full',
  offline: 'offline',
  shutdown: 'offline',
  paused: 'paused',
  stopped: 'paused',
};

/** What is wrong with a printer, from `lpstat -l -p`: its alerts, and whether it is stopped. */
export function cupsProblems(out: string): PrinterProblem[] {
  const problems: PrinterProblem[] = [];
  if (/^printer \S.* disabled since/m.test(out)) problems.push('paused');
  const alerts = /^\s*Alerts:\s*(.*)$/m.exec(out)?.[1] ?? '';
  for (const reason of alerts.split(/[\s,]+/).filter((one) => one && one !== 'none')) {
    const base = reason.replace(/-(error|warning|report)$/, '');
    const problem = REASONS[base];
    if (problem) problems.push(problem);
    else if (reason.endsWith('-error')) problems.push('error');
  }
  return [...new Set(problems)];
}

/** The jobs `lpstat -o` lists, one to a line. */
export const countJobs = (out: string): number => out.split(/\r?\n/).filter((line) => line.trim()).length;

/** A printer CUPS knows, by its name, or the default printer. */
export async function cupsCondition(printerName: string | undefined, label: string): Promise<PrinterCondition> {
  const subject = (name: string) => ({ kind: 'cups' as const, name });
  try {
    const name = printerName ?? (await defaultPrinter());
    if (!name) return conditionOf(subject(label), ['not-found'], null);
    const state = await runProgram(['lpstat', '-l', '-p', name], { missing: MISSING });
    if (state.code !== 0) {
      if (/invalid destination|does not exist|unknown destination/i.test(state.err)) return conditionOf(subject(name), ['not-found'], null);
      return conditionOf(subject(name), [], null, false, `CUPS did not say how ${name} is.`);
    }
    const jobs = await runOk(['lpstat', '-o', name], { missing: MISSING }).catch(() => '');
    return conditionOf(subject(printerName ?? name), cupsProblems(state.out), countJobs(jobs));
  } catch {
    return conditionOf(subject(printerName ?? label), [], null, false, `CUPS did not say how ${printerName ?? label} is.`);
  }
}
