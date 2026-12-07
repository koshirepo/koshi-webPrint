/**
 * The printers the agent can print on. Each takes a job already laid out as lines (see
 * `printing.ts` in the shared package) and puts it on paper, or in a file.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PrintedJob, PrinterKind } from './protocol';
import type { PrinterConfig } from './config';
import { escpos } from './escpos';
import { layout, toText } from './layout';
import windowsScript from './windows-print.ps1' with { type: 'text' };

export interface Printer {
  kind: PrinterKind;
  /** What the app shows: the printer's name, or where jobs go. */
  name: string;
  print: (job: PrintedJob) => Promise<void>;
}

/** A job that did not print, in words the cashier can act on. */
export class PrintError extends Error {}

export function printerFor(config: PrinterConfig): Printer {
  switch (config.kind) {
    case 'windows':
      return { kind: 'windows', name: config.name ?? 'Default printer', print: (job) => printOnWindows(job, config.name) };
    case 'network':
      return {
        kind: 'network',
        name: `${config.host}:${config.port}`,
        print: (job) => sendRaw(config.host, config.port, receiptBytes(job, config.columns, config.cut)),
      };
    case 'folder':
      return { kind: 'folder', name: config.path, print: async (job) => void saveToFolder(job, config.path, config.columns) };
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

let scriptPath: string | null = null;

/** The drawing script, written out once per run: a packaged agent carries it inside itself. */
function scriptFile(): string {
  if (!scriptPath) {
    scriptPath = join(mkdtempSync(join(tmpdir(), 'print-companion-')), 'windows-print.ps1');
    writeFileSync(scriptPath, windowsScript);
  }
  return scriptPath;
}

/** Runs Windows PowerShell without a window. A failure is said by its first error line, or else by `stopped`. */
export async function runPowerShell(args: readonly string[], timeoutMs: number, env?: Record<string, string>, stopped = 'Printing stopped unexpectedly'): Promise<string> {
  let child: ReturnType<typeof Bun.spawn>;
  try {
    child = Bun.spawn(['powershell.exe', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', ...args], {
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
      windowsHide: true,
      env: env ? { ...process.env, ...env } : undefined,
    });
  } catch {
    throw new PrintError('Windows PowerShell could not be started, so nothing can be printed on a Windows printer from this computer.');
  }
  const timer = setTimeout(() => child.kill(), timeoutMs);
  try {
    const [out, err, code] = await Promise.all([new Response(child.stdout as ReadableStream).text(), new Response(child.stderr as ReadableStream).text(), child.exited]);
    if (code !== 0) throw new PrintError(err.trim().split(/\r?\n/)[0] || `${stopped} (code ${code}).`);
    return out;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Prints a job on a printer Windows knows, through its driver, without a dialog. `outFile` is for
 * trying it out with a printer that writes files, such as Microsoft Print to PDF.
 */
export async function printOnWindows(job: PrintedJob, printerName?: string, outFile?: string): Promise<void> {
  const folder = mkdtempSync(join(tmpdir(), 'print-companion-job-'));
  const jobFile = join(folder, 'job.json');
  writeFileSync(jobFile, JSON.stringify(job));
  try {
    await runPowerShell(['-File', scriptFile(), '-Job', jobFile, ...(printerName ? ['-Printer', printerName] : []), ...(outFile ? ['-OutFile', outFile] : [])], 60_000);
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
  const out = await runPowerShell(['-Command', 'ConvertTo-Json -Compress -InputObject @(Get-CimInstance Win32_Printer | Select-Object Name, Default)'], 30_000);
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
