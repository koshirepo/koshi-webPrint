/**
 * The printers the companion can print on. Each takes a job laid out as lines (a receipt) or a
 * finished document (a PDF, a picture, a web page: see `documents.ts`) and puts it on paper, or in
 * a file.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PrintedDocumentJob, PrintedJob, PrinterKind } from './protocol';
import { DEFAULT_COLUMNS, type PagePrinterConfig, type PrinterConfig } from './config';
import { printDocumentOnWindows, saveDocumentToFolder } from './documents';
import { escpos } from './escpos';
import { layout, toText } from './layout';
import { PrintError, runPowerShell, scriptFile } from './powershell';
import windowsScript from './windows-print.ps1' with { type: 'text' };

export { PrintError, runPowerShell };

export interface Printer {
  kind: PrinterKind;
  /** What the app shows: the printer's name, or where jobs go. */
  name: string;
  print: (job: PrintedJob) => Promise<void>;
  /** `origin` is the site that sent it: a web page's pictures and styles may come from there. */
  printDocument: (job: PrintedDocumentJob, origin: string | null) => Promise<void>;
}

export function printerFor(config: PrinterConfig): Printer {
  switch (config.kind) {
    case 'windows':
      return {
        kind: 'windows',
        name: config.name ?? 'Default printer',
        print: (job) => printOnWindows(job, config.name),
        printDocument: (job, origin) => printDocumentOnWindows(job, config.name, origin),
      };
    case 'network':
      return {
        kind: 'network',
        name: `${config.host}:${config.port}`,
        print: (job) => sendRaw(config.host, config.port, receiptBytes(job, config.columns, config.cut)),
        printDocument: async () => {
          throw new PrintError('A receipt printer on the network prints receipts and slips only. Choose a printer for pages in Print Companion.');
        },
      };
    case 'folder':
      return {
        kind: 'folder',
        name: config.path,
        print: async (job) => void saveToFolder(job, config.path, config.columns),
        printDocument: async (job, origin) => void (await saveDocumentToFolder(job, config.path, origin)),
      };
  }
}

/** Where documents print. */
export const pagePrinterFor = (config: PagePrinterConfig): Printer => printerFor(config.kind === 'folder' ? { ...config, columns: DEFAULT_COLUMNS } : config);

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
  const folder = mkdtempSync(join(tmpdir(), 'print-companion-job-'));
  const jobFile = join(folder, 'job.json');
  writeFileSync(jobFile, JSON.stringify(job));
  try {
    await runPowerShell(['-File', scriptFile('windows-print.ps1', windowsScript), '-Job', jobFile, ...(printerName ? ['-Printer', printerName] : []), ...(outFile ? ['-OutFile', outFile] : [])], 60_000);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

export interface WindowsPrinter {
  name: string;
  isDefault: boolean;
}

/** The printers installed on this computer, the default one marked. */
export async function windowsPrinters(): Promise<WindowsPrinter[]> {
  // As UTF-8, so a printer named in another script reads right.
  const out = await runPowerShell(['-Command', '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; ConvertTo-Json -Compress -InputObject @(Get-CimInstance Win32_Printer | Select-Object Name, Default)'], 30_000);
  const list = JSON.parse(out.trim() || '[]') as { Name: string; Default: boolean }[];
  return list.map((printer) => ({ name: String(printer.Name), isDefault: Boolean(printer.Default) }));
}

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
