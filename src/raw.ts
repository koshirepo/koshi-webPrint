/**
 * Printers' own commands: ESC/POS for receipt printers, ZPL, TSPL and the like for label printers.
 * They are sent as they are, past any driver: to a Windows printer through its queue as RAW
 * (`windows-raw.ps1`), to a printer on the network on its raw port, or saved in a folder.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LabelLanguage, PrintedRawJob, RawLanguage } from './protocol';
import type { DrawerConfig } from './config';
import { toAscii } from './layout';
import { runPowerShell, scriptFile } from './powershell';
import { removeQuietly } from './temp';
import rawScript from './windows-raw.ps1' with { type: 'text' };

/** The script that sends commands to a Windows printer and reads its state. */
export const rawScriptFile = (): string => scriptFile('windows-raw.ps1', rawScript);

/** A job's commands, every copy one after the other. */
export function rawBytes(job: PrintedRawJob): Uint8Array {
  const one = job.raw.bytes;
  const all = new Uint8Array(one.length * job.copies);
  for (let copy = 0; copy < job.copies; copy++) all.set(one, copy * one.length);
  return all;
}

/**
 * Sends a job's commands to a printer Windows knows, as they are. `outFile` is for trying it out:
 * Windows writes the bytes there instead of sending them to the printer.
 */
export async function printRawOnWindows(job: PrintedRawJob, printerName?: string, outFile?: string): Promise<void> {
  const folder = mkdtempSync(join(tmpdir(), 'koshi-webprint-raw-'));
  const data = join(folder, 'commands.bin');
  writeFileSync(data, job.raw.bytes);
  try {
    await runPowerShell(
      ['-File', rawScriptFile(), '-Data', data, '-Title', job.title, '-Copies', String(job.copies), ...(printerName ? ['-Printer', printerName] : []), ...(outFile ? ['-OutFile', outFile] : [])],
      60_000,
    );
  } finally {
    removeQuietly(folder);
  }
}

const EXTENSIONS: Record<RawLanguage, string> = { escpos: 'bin', zpl: 'zpl', epl: 'epl', tspl: 'tspl', cpcl: 'cpcl', dpl: 'dpl', sbpl: 'sbpl', escp: 'prn', pcl: 'pcl' };

/** Saves a job's commands in a folder, named by when it came, what it is, and its language. Returns the file. */
export function saveRawToFolder(job: PrintedRawJob, folder: string): string {
  mkdirSync(folder, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const what = job.title.replace(/[^\w.-]+/g, '-').slice(0, 60);
  const file = join(folder, `${stamp}-${Math.random().toString(36).slice(2, 6)}-${what}.${EXTENSIONS[job.raw.language]}`);
  writeFileSync(file, rawBytes(job));
  return file;
}

/* --------------------------------- cash drawer --------------------------------- */

/**
 * ESC/POS's "generate pulse" (ESC p): the receipt printer pulses the connector the drawer is wired
 * to, for 50 ms with 500 ms after, and the drawer springs open.
 */
export function drawerPulse(drawer: DrawerConfig): Uint8Array {
  return Uint8Array.from([0x1b, 0x70, drawer.pin === 5 ? 1 : 0, 25, 250]);
}

/** The job that opens a cash drawer: the pulse, sent to the receipt printer as ESC/POS. */
export function drawerJob(drawer: DrawerConfig): PrintedRawJob {
  return { title: 'Cash drawer', copies: 1, raw: { language: 'escpos', bytes: drawerPulse(drawer) } };
}

/* --------------------------------- test labels --------------------------------- */

/** Label languages a test label can be written in. */
export const TEST_LABEL_LANGUAGES = ['zpl', 'epl', 'tspl', 'cpcl'] as const satisfies readonly LabelLanguage[];

/**
 * A label to check a label printer with, in its language: a frame, Koshi webPrint's name and when
 * it printed, within 50 by 25 mm at 203 dots per inch, on the labels the printer is set up for.
 * Null for a language with no test label.
 */
export function testLabelJob(language: LabelLanguage, printedAt: string): PrintedRawJob | null {
  // Label printers' built-in fonts print plain ASCII; quotes would end a field in some languages.
  const when = toAscii(printedAt).replace(/["\\^~]/g, '');
  const lines: Partial<Record<LabelLanguage, string[]>> = {
    zpl: ['^XA', '^FO20,20^GB360,160,3^FS', '^FO40,40^A0N,32,32^FDKoshi webPrint^FS', '^FO40,85^A0N,24,24^FDTest label^FS', `^FO40,125^A0N,20,20^FD${when}^FS`, '^XZ'],
    // A blank line first ends anything left half-sent; N clears the printer's image of the label.
    epl: ['', 'N', 'X20,20,3,380,180', 'A40,40,0,4,1,1,N,"Koshi webPrint"', 'A40,85,0,3,1,1,N,"Test label"', `A40,125,0,2,1,1,N,"${when}"`, 'P1'],
    tspl: ['CLS', 'BOX 20,20,380,180,3', 'TEXT 40,40,"3",0,1,1,"Koshi webPrint"', 'TEXT 40,85,"2",0,1,1,"Test label"', `TEXT 40,125,"1",0,1,1,"${when}"`, 'PRINT 1,1'],
    cpcl: ['! 0 200 200 210 1', 'BOX 20 20 380 180 3', 'TEXT 4 0 40 30 Koshi webPrint', 'TEXT 7 0 40 95 Test label', `TEXT 7 0 40 130 ${when}`, 'FORM', 'PRINT'],
  };
  const text = lines[language];
  if (!text) return null;
  return { title: 'Test label', copies: 1, raw: { language, bytes: new Uint8Array(Buffer.from(`${text.join('\r\n')}\r\n`, 'latin1')) } };
}
