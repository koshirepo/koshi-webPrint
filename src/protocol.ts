/**
 * What Print Companion accepts and answers: the contract with every web app that prints through it.
 * PROTOCOL.md says the same for people; `client/print-companion.ts` is a ready client for apps.
 *
 * A web app sends a document already laid out, as lines. The companion only knows how to put lines
 * on paper (a page printer, a receipt roll, a file), so how a document looks is the app's to decide,
 * and changes to it never need a new companion on every computer.
 */
import { z } from 'zod';

/** What the companion calls itself in its status, so an app knows it reached the companion and not something else. */
export const AGENT_NAME = 'print-companion';
/** Raised when what the companion accepts changes in a way an older app or companion cannot follow. */
export const PROTOCOL = 1;
/** Where the companion listens unless it was set up otherwise. */
export const DEFAULT_PORT = 17777;
/** Every answer carries it, with the companion's version: how its installer finds it running. */
export const AGENT_HEADER = 'X-Print-Companion';

export const PRINT_ALIGNS = ['left', 'center', 'right'] as const;

const printText = (max: number) => z.string().max(max);

/**
 * One line of a printed document. A `pair` is a label on the left and a value on the right, the
 * way receipts show amounts; when both do not fit on one line the value goes under the label.
 */
export const printLine = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('text'),
    text: printText(1000),
    align: z.enum(PRINT_ALIGNS).default('left'),
    bold: z.boolean().default(false),
    /** Twice the size: a heading, an amount to stand out. */
    large: z.boolean().default(false),
  }),
  z.object({ kind: z.literal('pair'), left: printText(300), right: printText(300), bold: z.boolean().default(false), large: z.boolean().default(false) }),
  /** A line across the paper. */
  z.object({ kind: z.literal('rule') }),
  /** Some space. */
  z.object({ kind: z.literal('gap') }),
]);
/** A line as an app writes it: the defaults may be left out. */
export type PrintLine = z.input<typeof printLine>;
/** A line as the companion reads it, with every default filled in. */
export type PrintedLine = z.output<typeof printLine>;

export const MAX_PRINT_COPIES = 5;

export const printJob = z.object({
  /** What the job is called in the printer's queue, such as a receipt number. */
  title: z.string().trim().min(1).max(100),
  lines: z.array(printLine).min(1).max(400),
  copies: z.number().int().min(1).max(MAX_PRINT_COPIES).default(1),
});
export type PrintJob = z.input<typeof printJob>;
export type PrintedJob = z.output<typeof printJob>;

export const PRINTER_KINDS = ['windows', 'network', 'folder'] as const;
export type PrinterKind = (typeof PRINTER_KINDS)[number];

export const PRINTER_KIND_LABELS: Record<PrinterKind, string> = {
  windows: 'Printer on this computer',
  network: 'Receipt printer on the network',
  folder: 'Saved to a folder (no printer)',
};

/** What `GET /status` answers. */
export interface AgentStatus {
  agent: typeof AGENT_NAME;
  version: string;
  protocol: number;
  printer: { kind: PrinterKind; name: string };
}

/** A page to check the printer with. */
export function testPrintJob(printedAt: string): PrintJob {
  return {
    title: 'Test page',
    lines: [
      { kind: 'text', text: 'Print Companion', align: 'center', bold: true, large: true },
      { kind: 'rule' },
      { kind: 'text', text: 'TEST PAGE', align: 'center', bold: true },
      { kind: 'text', text: 'Documents will print like this.', align: 'center' },
      { kind: 'rule' },
      { kind: 'pair', left: 'Left', right: 'Right' },
      { kind: 'pair', left: 'Bold', right: '1,234.00', bold: true },
      { kind: 'pair', left: 'Large', right: '99.00', bold: true, large: true },
      { kind: 'rule' },
      { kind: 'text', text: `Printed ${printedAt}.`, align: 'center' },
    ],
  };
}
