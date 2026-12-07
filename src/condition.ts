/**
 * Whether a printer can print now, as far as it tells: out of paper, cover open, offline.
 *
 * A printer Windows knows is described by Windows' queue, which knows what the driver and the port
 * tell it: much for an office printer, often little for a receipt printer. A receipt printer on the
 * network is asked itself, in ESC/POS's real-time status commands, which it answers even while it
 * has stopped; a label printer on the network the same way in ZPL (~HS) or TSPL (ESC !?).
 */
import { connect } from 'node:net';
import { PRINTER_WARNINGS, type LabelLanguage, type PrinterCondition, type PrinterKind, type PrinterProblem } from './protocol';
import { PLATFORM } from './platform';
import { runPowerShell } from './powershell';
import { rawScriptFile } from './raw';

type Subject = PrinterCondition['printer'];

const WORDS: Record<PrinterProblem, string> = {
  'not-found': 'is not on this computer',
  offline: 'is offline: check that it is switched on and connected',
  paused: PLATFORM === 'windows' ? 'is paused in Windows' : 'is paused in the printer settings',
  'paper-out': 'is out of paper',
  'paper-jam': 'has a paper jam',
  'cover-open': 'has its cover open',
  'ribbon-out': 'is out of ribbon',
  'ink-out': 'is out of ink or toner',
  'output-full': 'has a full output tray',
  error: 'needs attention',
  'paper-low': 'is running low on paper',
  'ink-low': 'is running low on ink or toner',
};

const listed = (parts: string[]): string => (parts.length < 2 ? (parts[0] ?? '') : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`);

/** A printer's condition from what is wrong with it; `known: false` when it did not say. */
export function conditionOf(printer: Subject, problems: PrinterProblem[], jobs: number | null, known = true, unknownMessage?: string): PrinterCondition {
  const unique = [...new Set(problems)];
  const blocking = unique.some((problem) => !PRINTER_WARNINGS.includes(problem));
  const ready = blocking ? false : known ? true : null;
  let message: string;
  if (unique.length > 0) message = `${printer.name} ${listed(unique.map((problem) => WORDS[problem]))}.`;
  else if (!known) message = unknownMessage ?? `${printer.name} does not say whether it is ready.`;
  else message = jobs ? `${printer.name} is ready, with ${jobs} job${jobs === 1 ? '' : 's'} waiting.` : `${printer.name} is ready.`;
  return { printer: { kind: printer.kind, name: printer.name }, ready, problems: unique, jobs, message };
}

/* --------------------------------- Windows' queue --------------------------------- */

/** What `windows-raw.ps1 -Status` says. */
export interface SpoolerState {
  name: string;
  found: boolean;
  status?: number;
  attributes?: number;
  jobs?: number;
}

/** Windows' PRINTER_STATUS_* flags, as problems. */
const SPOOLER_FLAGS: [number, PrinterProblem][] = [
  [0x1, 'paused'],
  [0x2, 'error'],
  [0x8, 'paper-jam'],
  [0x10, 'paper-out'],
  [0x20, 'error'], // waiting for paper to be fed by hand
  [0x40, 'error'], // a problem with the paper
  [0x80, 'offline'],
  [0x800, 'output-full'],
  [0x1000, 'offline'], // not available
  [0x20000, 'ink-low'],
  [0x40000, 'ink-out'],
  [0x100000, 'error'], // needs someone to see to it
  [0x200000, 'error'], // out of memory
  [0x400000, 'cover-open'],
];
const WORK_OFFLINE = 0x400;

/** The problems Windows' queue knows of: its status flags, and "Use Printer Offline". */
export function spoolerProblems(status: number, attributes: number): PrinterProblem[] {
  const problems = SPOOLER_FLAGS.filter(([flag]) => (status & flag) !== 0).map(([, problem]) => problem);
  if (attributes & WORK_OFFLINE) problems.push('offline');
  return [...new Set(problems)];
}

export function fromSpooler(kind: PrinterKind, state: SpoolerState): PrinterCondition {
  const printer = { kind, name: state.name };
  if (!state.found) return conditionOf(printer, ['not-found'], null);
  return conditionOf(printer, spoolerProblems(state.status ?? 0, state.attributes ?? 0), state.jobs ?? 0);
}

/** A printer Windows knows, by its name, or the default printer. */
export async function windowsCondition(printerName: string | undefined, label: string): Promise<PrinterCondition> {
  try {
    const out = await runPowerShell(['-File', rawScriptFile(), '-Status', ...(printerName ? ['-Printer', printerName] : [])], 20_000);
    return fromSpooler('windows', JSON.parse(out) as SpoolerState);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return conditionOf({ kind: 'windows', name: printerName ?? label }, /no default printer/i.test(reason) ? ['not-found'] : [], null, false, `Windows did not say how ${printerName ?? label} is.`);
  }
}

/* ---------------------------------- the network ---------------------------------- */

/**
 * Sends `bytes` to a printer's raw port and reads what it answers, until `enough` says so or the
 * time is up. `reached: false` when it could not be reached at all.
 */
export function ask(host: string, port: number, bytes: Uint8Array | null, enough: (reply: Buffer) => boolean, timeoutMs = 2500): Promise<{ reached: boolean; reply: Buffer }> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let reached = false;
    let settled = false;
    const socket = connect({ host, port });
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve({ reached, reply: Buffer.concat(chunks) });
    };
    const timer = setTimeout(finish, timeoutMs);
    socket.once('error', finish);
    socket.once('close', finish);
    socket.once('connect', () => {
      reached = true;
      if (!bytes) return finish();
      socket.write(bytes);
    });
    socket.on('data', (chunk) => {
      chunks.push(Buffer.from(chunk));
      if (enough(Buffer.concat(chunks))) finish();
    });
  });
}

/** DLE EOT 1, 2 and 4: the printer, why it stopped, and the paper roll. */
export const ESCPOS_STATUS_QUERY = Uint8Array.from([0x10, 0x04, 0x01, 0x10, 0x04, 0x02, 0x10, 0x04, 0x04]);

/** What a receipt printer's answers to DLE EOT say is wrong; null when the answer is not one. */
export function escposProblems(reply: Uint8Array): PrinterProblem[] | null {
  // Every answer has bit 1 and bit 4 set, and bit 0 and bit 7 clear.
  const answer = (byte: number | undefined) => byte !== undefined && (byte & 0x93) === 0x12;
  const [printer, stopped, paper] = reply;
  if (!answer(printer)) return null;
  const problems: PrinterProblem[] = [];
  if (answer(stopped)) {
    if (stopped! & 0x04) problems.push('cover-open');
    if (stopped! & 0x20) problems.push('paper-out');
    if (stopped! & 0x40) problems.push('error');
  }
  if (answer(paper)) {
    if (paper! & 0x60) problems.push('paper-out');
    else if (paper! & 0x0c) problems.push('paper-low');
  }
  // Offline, for no reason it gave.
  if (printer! & 0x08 && !problems.some((problem) => !PRINTER_WARNINGS.includes(problem))) problems.push('offline');
  return [...new Set(problems)];
}

/** ~HS: the label printer's host status, three lines between STX and ETX. */
export const ZPL_STATUS_QUERY = new Uint8Array(Buffer.from('~HS\r\n', 'latin1'));

/** What a ZPL printer's host status says is wrong; null when it is not one. */
export function zplProblems(reply: string): PrinterProblem[] | null {
  const lines = [...reply.matchAll(/\x02([^\x02\x03]*)\x03/g)].map((match) => match[1]!.split(','));
  const [first, second] = lines;
  if (!first || !second || first.length < 12 || second.length < 5) return null;
  const problems: PrinterProblem[] = [];
  if (first[1] === '1') problems.push('paper-out');
  if (first[2] === '1') problems.push('paused');
  if (first[10] === '1' || first[11] === '1') problems.push('error'); // too cold, or too hot
  if (second[2] === '1') problems.push('cover-open'); // the print head is up
  // A ribbon is out only when the printer prints with one (thermal transfer).
  if (second[3] === '1' && second[4] === '1') problems.push('ribbon-out');
  return problems;
}

/** ESC !?: a TSPL printer's state, in one byte, which it answers even while stopped. */
export const TSPL_STATUS_QUERY = Uint8Array.from([0x1b, 0x21, 0x3f]);

export function tsplProblems(reply: Uint8Array): PrinterProblem[] | null {
  const state = reply[0];
  if (state === undefined) return null;
  const problems: PrinterProblem[] = [];
  if (state & 0x01) problems.push('cover-open'); // the print head is open
  if (state & 0x02) problems.push('paper-jam');
  if (state & 0x04) problems.push('paper-out');
  if (state & 0x08) problems.push('ribbon-out');
  if (state & 0x10) problems.push('paused');
  if (state & 0x80) problems.push('error');
  return problems;
}

const unreachable = (printer: Subject): PrinterCondition => ({
  ...conditionOf(printer, ['offline'], null),
  message: `${printer.name} could not be reached on the network: check that it is switched on and connected.`,
});

/** A receipt printer on the network, asked in ESC/POS. */
export async function escposCondition(printer: Subject, host: string, port: number): Promise<PrinterCondition> {
  const { reached, reply } = await ask(host, port, ESCPOS_STATUS_QUERY, (bytes) => bytes.length >= 3);
  if (!reached) return unreachable(printer);
  const problems = escposProblems(reply);
  if (!problems) return conditionOf(printer, [], null, false, `${printer.name} answers on the network, but does not say whether it has paper.`);
  return conditionOf(printer, problems, null);
}

/** A label printer on the network: asked in its language where it has a status command, else only whether it answers. */
export async function labelCondition(printer: Subject, host: string, port: number, language: LabelLanguage): Promise<PrinterCondition> {
  const query = language === 'zpl' ? ZPL_STATUS_QUERY : language === 'tspl' ? TSPL_STATUS_QUERY : null;
  const enough = language === 'zpl' ? (bytes: Buffer) => bytes.toString('latin1').split('\x03').length > 3 : (bytes: Buffer) => bytes.length >= 1;
  const { reached, reply } = await ask(host, port, query, enough);
  if (!reached) return unreachable(printer);
  const problems = language === 'zpl' ? zplProblems(reply.toString('latin1')) : language === 'tspl' ? tsplProblems(reply) : null;
  if (!problems) return conditionOf(printer, [], null, false, `${printer.name} answers on the network, but does not say whether it has labels.`);
  return conditionOf(printer, problems, null);
}
