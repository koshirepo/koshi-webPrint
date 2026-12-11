/**
 * The printers Koshi webPrint can print on. Each takes a job laid out as lines (a receipt), a
 * finished document (a PDF, a picture, a web page: see `documents.ts`) or the printer's own
 * commands (see `raw.ts`), and puts it on paper, or in a file. Each also says whether it can print
 * now (see `condition.ts`), and a receipt printer opens the cash drawer plugged into it.
 *
 * A printer the computer knows prints through Windows' own printing on Windows, and through CUPS
 * on macOS and Linux (see `cups.ts`).
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LabelLanguage, PrintedDocumentJob, PrintedJob, PrintedRawJob, PrinterCondition, PrinterKind } from './protocol';
import { DEFAULT_COLUMNS, takesEscpos, type DrawerConfig, type LabelPrinterConfig, type PagePrinterConfig, type PrinterConfig } from './config';
import { conditionOf, escposCondition, labelCondition, windowsCondition } from './condition';
import { cupsCondition, cupsPrinters, printDocumentOnCups, printOnCups, printRawOnCups } from './cups';
import { printDocumentOnWindows, saveDocumentToFolder } from './documents';
import { escpos } from './escpos';
import { layout, toText } from './layout';
import { LOCAL_KIND, PLATFORM } from './platform';
import { PrintError, runPowerShell, scriptFile } from './powershell';
import { drawerJob, printRawOnWindows, rawBytes, saveRawToFolder } from './raw';
import { removeQuietly } from './temp';
import windowsScript from './windows-print.ps1' with { type: 'text' };

export { PrintError, runPowerShell };

/** Not done because the person at the computer has yet to set something up: a label printer, a cash drawer. */
export class NotSetUp extends PrintError {}

export interface Printer {
  kind: PrinterKind;
  /** What the app shows: the printer's name, or where jobs go. */
  name: string;
  print: (job: PrintedJob) => Promise<void>;
  /** `origin` is the site that sent it: a web page's pictures and styles may come from there. */
  printDocument: (job: PrintedDocumentJob, origin: string | null) => Promise<void>;
  /** Sends a job's commands to the printer as they are. */
  printRaw: (job: PrintedRawJob) => Promise<void>;
  /** Whether it takes ESC/POS commands, as set up: a receipt printer. */
  escpos: boolean;
  /** The language of the labels it prints, for a label printer. */
  language?: LabelLanguage;
  /** Opens the cash drawer plugged into it; null when none is. */
  openDrawer: (() => Promise<void>) | null;
  /** Whether it can print now, as far as it tells. */
  condition: () => Promise<PrinterCondition>;
}

/** Saves a note that the drawer would have opened: a folder has no drawer, but trying Koshi webPrint out shows it. */
function noteDrawer(folder: string, drawer: DrawerConfig): void {
  mkdirSync(folder, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  writeFileSync(join(folder, `${stamp}-${Math.random().toString(36).slice(2, 6)}-Cash-drawer.txt`), `Cash drawer opened (pin ${drawer.pin}).\n`);
}

/** How this computer prints on a printer it knows, by its name (none: the default printer). */
interface LocalPrinting {
  print: (job: PrintedJob, printerName?: string) => Promise<void>;
  printDocument: (job: PrintedDocumentJob, printerName: string | undefined, origin: string | null) => Promise<void>;
  printRaw: (job: PrintedRawJob, printerName?: string) => Promise<void>;
  condition: (printerName: string | undefined, label: string) => Promise<PrinterCondition>;
}
const WINDOWS: LocalPrinting = { print: (job, name) => printOnWindows(job, name), printDocument: printDocumentOnWindows, printRaw: (job, name) => printRawOnWindows(job, name), condition: windowsCondition };
const CUPS: LocalPrinting = { print: printOnCups, printDocument: printDocumentOnCups, printRaw: printRawOnCups, condition: cupsCondition };
const LOCAL = PLATFORM === 'windows' ? WINDOWS : CUPS;

const folderCondition = (name: string): Promise<PrinterCondition> => Promise.resolve({ ...conditionOf({ kind: 'folder', name }, [], null), message: `Each job is saved in ${name}.` });

/** Where jobs laid out as lines print, and ESC/POS commands: the printer for receipts. Also any printer a job names. */
export function printerFor(config: PrinterConfig): Printer {
  const drawer = config.drawer;
  switch (config.kind) {
    case 'windows':
    case 'cups': {
      const name = config.name ?? 'Default printer';
      const escpos = takesEscpos(config);
      // Through CUPS a receipt printer is often set up with no driver at all, so it is sent ESC/POS.
      const asEscpos = LOCAL === CUPS && escpos;
      return {
        kind: LOCAL_KIND,
        name,
        print: asEscpos
          ? (job) => LOCAL.printRaw({ title: job.title, copies: 1, raw: { language: 'escpos', bytes: receiptBytes(job, config.columns ?? DEFAULT_COLUMNS, true) } }, config.name)
          : (job) => LOCAL.print(job, config.name),
        printDocument: (job, origin) => LOCAL.printDocument(job, config.name, origin),
        printRaw: (job) => LOCAL.printRaw(job, config.name),
        escpos,
        openDrawer: drawer ? () => LOCAL.printRaw(drawerJob(drawer), config.name) : null,
        condition: () => LOCAL.condition(config.name, name),
      };
    }
    case 'network': {
      const name = `${config.host}:${config.port}`;
      return {
        kind: 'network',
        name,
        print: (job) => sendRaw(config.host, config.port, receiptBytes(job, config.columns, config.cut)),
        printDocument: async () => {
          throw new PrintError('A receipt printer on the network prints receipts and slips only. Choose a printer for pages in Koshi webPrint.');
        },
        printRaw: (job) => sendRaw(config.host, config.port, rawBytes(job)),
        escpos: true,
        openDrawer: drawer ? () => sendRaw(config.host, config.port, drawerJob(drawer).raw.bytes) : null,
        condition: () => escposCondition({ kind: 'network', name }, config.host, config.port),
      };
    }
    case 'folder':
      return {
        kind: 'folder',
        name: config.path,
        print: async (job) => void saveToFolder(job, config.path, config.columns),
        printDocument: async (job, origin) => void (await saveDocumentToFolder(job, config.path, origin)),
        printRaw: async (job) => void saveRawToFolder(job, config.path),
        escpos: true,
        openDrawer: drawer ? async () => noteDrawer(config.path, drawer) : null,
        condition: () => folderCondition(config.path),
      };
  }
}

/** Where documents print. */
export const pagePrinterFor = (config: PagePrinterConfig): Printer => printerFor(config.kind === 'folder' ? { ...config, columns: DEFAULT_COLUMNS } : config);

/** Where label printers' commands print. A label printer takes nothing else. */
export function labelPrinterFor(config: LabelPrinterConfig): Printer {
  const onlyLabels = async () => {
    throw new PrintError('The printer for labels prints labels from an app’s own commands only.');
  };
  const common = { print: onlyLabels, printDocument: onlyLabels, escpos: false, language: config.language, openDrawer: null };
  switch (config.kind) {
    case 'windows':
    case 'cups':
      return { ...common, kind: LOCAL_KIND, name: config.name, printRaw: (job) => LOCAL.printRaw(job, config.name), condition: () => LOCAL.condition(config.name, config.name) };
    case 'network': {
      const name = `${config.host}:${config.port}`;
      return { ...common, kind: 'network', name, printRaw: (job) => sendRaw(config.host, config.port, rawBytes(job)), condition: () => labelCondition({ kind: 'network', name }, config.host, config.port, config.language) };
    }
    case 'folder':
      return { ...common, kind: 'folder', name: config.path, printRaw: async (job) => void saveRawToFolder(job, config.path), condition: () => folderCondition(config.path) };
  }
}

/* ------------------------------ receipt printers ------------------------------ */

/** The ESC/POS bytes of a job: every copy, each cut off on its own. */
export function receiptBytes(job: PrintedJob, columns: number, cut: boolean): Uint8Array {
  const one = escpos(layout(job.lines, columns, true), { cut });
  const all = new Uint8Array(one.length * job.copies);
  for (let copy = 0; copy < job.copies; copy++) all.set(one, copy * one.length);
  return all;
}

/** Sends bytes to a printer's raw port (9100 on most) and lets go once they are out. */
export function sendRaw(host: string, port: number, bytes: Uint8Array, timeoutMs = 10_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const where = `${host}:${port}`;
    const socket = connect({ host, port });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new PrintError(`The printer at ${where} did not answer. Check that it is on and connected to the network.`));
    }, timeoutMs);
    socket.once('error', (error) => {
      clearTimeout(timer);
      reject(new PrintError(`The printer at ${where} could not be reached (${error.message}). Check that it is on and connected to the network.`));
    });
    socket.once('connect', () => {
      socket.end(bytes, () => {
        clearTimeout(timer);
        resolve();
        // Some printers never close their side; do not wait on them.
        setTimeout(() => socket.destroy(), 1000).unref?.();
      });
    });
  });
}

/* ------------------------------ Windows printers ------------------------------ */

/**
 * Prints a job on a printer Windows knows, through its driver, without a dialog. `outFile` is for
 * trying it out with a printer that writes files, such as Microsoft Print to PDF.
 */
export async function printOnWindows(job: PrintedJob, printerName?: string, outFile?: string): Promise<void> {
  const folder = mkdtempSync(join(tmpdir(), 'koshi-webprint-job-'));
  const jobFile = join(folder, 'job.json');
  writeFileSync(jobFile, JSON.stringify(job));
  try {
    await runPowerShell(['-File', scriptFile('windows-print.ps1', windowsScript), '-Job', jobFile, ...(printerName ? ['-Printer', printerName] : []), ...(outFile ? ['-OutFile', outFile] : [])], 60_000);
  } finally {
    removeQuietly(folder);
  }
}

export interface SystemPrinter {
  name: string;
  isDefault: boolean;
}

/** The printers installed on this computer, the default one marked. */
export async function windowsPrinters(): Promise<SystemPrinter[]> {
  // As UTF-8, so a printer named in another script reads right.
  const out = await runPowerShell(['-Command', '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; ConvertTo-Json -Compress -InputObject @(Get-CimInstance Win32_Printer | Select-Object Name, Default)'], 30_000);
  const list = JSON.parse(out.trim() || '[]') as { Name: string; Default: boolean }[];
  return list.map((printer) => ({ name: String(printer.Name), isDefault: Boolean(printer.Default) }));
}

/** The printers this computer knows, the default one marked. */
export const systemPrinters: () => Promise<SystemPrinter[]> = PLATFORM === 'windows' ? windowsPrinters : cupsPrinters;

/* ----------------------------------- folder ----------------------------------- */

/** Saves a job as a text file, named by when it came and what it is. Returns the file. */
export function saveToFolder(job: PrintedJob, folder: string, columns: number): string {
  mkdirSync(folder, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const what = job.title.replace(/[^\w.-]+/g, '-').slice(0, 60);
  const file = join(folder, `${stamp}-${Math.random().toString(36).slice(2, 6)}-${what}.txt`);
  writeFileSync(file, toText(job.lines, columns));
  return file;
}
