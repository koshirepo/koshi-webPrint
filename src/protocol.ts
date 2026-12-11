/**
 * What Koshi webPrint accepts and answers: the contract with every web app that prints through it.
 * PROTOCOL.md says the same for people; `client/koshi-webprint.ts` is a ready client for apps.
 *
 * A web app sends a document already laid out: as lines (a receipt, a slip), as a finished PDF,
 * picture or web page (a certificate, a report), or in the printer's own commands (ESC/POS for a
 * receipt printer, ZPL or TSPL for a label printer). Koshi webPrint only puts it on paper (a page
 * printer, a receipt roll, a label printer, a file), so how a document looks is the app's to
 * decide, and changes to it never need a new version on every computer.
 *
 * `PROTOCOL` is raised only when something an older app relies on changes. What is added, such as
 * a new kind of document, is announced in the status's `features` instead.
 */
import { z } from 'zod';

/** What Koshi webPrint calls itself in its status, so an app knows it reached Koshi webPrint and not something else. */
export const AGENT_NAME = 'koshi-webprint';
/** Raised when what Koshi webPrint accepts changes in a way an older app or an older Koshi webPrint cannot follow. */
export const PROTOCOL = 1;
/** Where Koshi webPrint listens unless it was set up otherwise. */
export const DEFAULT_PORT = 17777;
/** Every answer carries it, with Koshi webPrint's version: how its installer finds it running. */
export const AGENT_HEADER = 'X-Koshi-WebPrint';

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
/** A line as Koshi webPrint reads it, with every default filled in. */
export type PrintedLine = z.output<typeof printLine>;

export const MAX_PRINT_COPIES = 5;

const jobTitle = z.string().trim().min(1).max(100);
const copies = z.number().int().min(1).max(MAX_PRINT_COPIES).default(1);
/** A printer on the computer by its name, as `GET /printers` lists it. Left out: the one set up for the job. */
const printerName = z.string().trim().min(1).max(260).optional();

/** A document laid out as lines: receipts, slips, tickets. */
export const printJob = z.object({
  /** What the job is called in the printer's queue, such as a receipt number. */
  title: jobTitle,
  lines: z.array(printLine).min(1).max(400),
  copies,
  printer: printerName,
});
export type PrintJob = z.input<typeof printJob>;
export type PrintedJob = z.output<typeof printJob>;

/* ---------------------------------- documents ---------------------------------- */

/** Paper most printers know by name, in millimetres, upright. */
export const PAPER_SIZES = {
  A3: { width: 297, height: 420 },
  A4: { width: 210, height: 297 },
  A5: { width: 148, height: 210 },
  A6: { width: 105, height: 148 },
  Letter: { width: 215.9, height: 279.4 },
  Legal: { width: 215.9, height: 355.6 },
} as const;
export type PaperName = keyof typeof PAPER_SIZES;
export const PAPER_NAMES = Object.keys(PAPER_SIZES) as [PaperName, ...PaperName[]];

const millimetres = (min: number, max: number) => z.number().min(min).max(max);
const margin = millimetres(0, 100);

/** How a document goes on the paper. Everything may be left out. */
export const pageOptions = z.object({
  /** Paper by name, or its size in millimetres. Left out: the paper the printer is set up with. */
  size: z.union([z.enum(PAPER_NAMES), z.object({ width: millimetres(20, 2000), height: millimetres(20, 2000) })]).optional(),
  /** Left out: each page turned to suit (a wide page printed across the paper). */
  orientation: z.enum(['portrait', 'landscape']).optional(),
  /** Blank space at the edges, in millimetres: one for all four, or each. */
  margins: z.union([margin, z.object({ top: margin.default(0), right: margin.default(0), bottom: margin.default(0), left: margin.default(0) })]).optional(),
  /**
   * `shrink`: smaller to fit the paper when it is larger (PDFs and pictures, unless told otherwise);
   * `fit`: as large as fits; `actual`: its own size (web pages, unless told otherwise).
   */
  scale: z.enum(['shrink', 'fit', 'actual']).optional(),
  /** Left out: as the printer is set up. */
  color: z.enum(['color', 'mono']).optional(),
  /** Left out: as the printer is set up. */
  duplex: z.enum(['one-sided', 'long-edge', 'short-edge']).optional(),
});
export type PageOptions = z.input<typeof pageOptions>;
export type PageSettings = z.output<typeof pageOptions>;

/** The largest document, as sent: base64 makes 24 MB of PDF into 32. */
export const MAX_DOCUMENT_CHARS = 32 * 1024 * 1024;
export const MAX_HTML_CHARS = 16 * 1024 * 1024;

const PNG = [0x89, 0x50, 0x4e, 0x47];
const JPEG = [0xff, 0xd8, 0xff];
const PDF = [0x25, 0x50, 0x44, 0x46, 0x2d]; // %PDF-
const startsWith = (bytes: Uint8Array, magic: number[]) => magic.every((byte, at) => bytes[at] === byte);

/** Bytes sent as base64, plain or as a `data:` address (what `FileReader.readAsDataURL` gives); null if it is not base64. */
function fromBase64(text: string): Uint8Array | null {
  const base64 = text.replace(/^data:[^,]*;base64,/, '').replace(/\s+/g, '');
  return /^[A-Za-z0-9+/]+={0,2}$/.test(base64) ? new Uint8Array(Buffer.from(base64, 'base64')) : null;
}

/** A file as base64. */
const fileData = (what: string, check: (bytes: Uint8Array) => boolean) =>
  z
    .string()
    .max(MAX_DOCUMENT_CHARS)
    .transform((text, context) => {
      const bytes = fromBase64(text);
      if (!bytes || !check(bytes)) {
        context.addIssue({ code: 'custom', message: `not ${what} in base64` });
        return z.NEVER;
      }
      return bytes;
    });

export const printDocument = z.discriminatedUnion('type', [
  z.object({ type: z.literal('pdf'), data: fileData('a PDF', (bytes) => startsWith(bytes, PDF)) }),
  /** A PNG or a JPEG. */
  z.object({ type: z.literal('image'), data: fileData('a PNG or a JPEG', (bytes) => startsWith(bytes, PNG) || startsWith(bytes, JPEG)) }),
  /**
   * A web page, laid out by Microsoft Edge (or Google Chrome) as it would print from the browser.
   * Scripts do not run; pictures, styles and fonts load from the sending site and https addresses.
   */
  z.object({ type: z.literal('html'), html: z.string().min(1).max(MAX_HTML_CHARS) }),
]);

/** A finished document: a PDF, a picture or a web page. Certificates, reports, letters. */
export const documentJob = z.object({
  title: jobTitle,
  document: printDocument,
  page: pageOptions.default({}),
  copies,
  printer: printerName,
});
export type DocumentJob = z.input<typeof documentJob>;
export type PrintedDocumentJob = z.output<typeof documentJob>;

/* ------------------------------- printer commands ------------------------------- */

/** The printer languages a job of commands may be in. */
export const RAW_LANGUAGES = ['escpos', 'zpl', 'epl', 'tspl', 'cpcl', 'dpl', 'sbpl', 'escp', 'pcl'] as const;
export type RawLanguage = (typeof RAW_LANGUAGES)[number];
/** The languages of label printers: what the printer for labels takes. */
export const LABEL_LANGUAGES = ['zpl', 'epl', 'tspl', 'cpcl', 'dpl', 'sbpl'] as const satisfies readonly RawLanguage[];
export type LabelLanguage = (typeof LABEL_LANGUAGES)[number];

export const LANGUAGE_NAMES: Record<RawLanguage, string> = {
  escpos: 'ESC/POS (receipt printers)',
  zpl: 'ZPL (Zebra)',
  epl: 'EPL (older Zebra and Eltron)',
  tspl: 'TSPL (TSC, and most low-cost label printers)',
  cpcl: 'CPCL (Zebra mobile printers)',
  dpl: 'DPL (Honeywell Datamax)',
  sbpl: 'SBPL (SATO)',
  escp: 'ESC/P (dot-matrix printers)',
  pcl: 'PCL (laser printers)',
};

/**
 * Where commands in a language print when the job names no printer: ESC/POS on the printer for
 * receipts, a label language on the printer for labels. Anything else only on a printer it names.
 */
export function rawDestination(language: RawLanguage): 'receipts' | 'labels' | null {
  if (language === 'escpos') return 'receipts';
  return (LABEL_LANGUAGES as readonly RawLanguage[]).includes(language) ? 'labels' : null;
}

/**
 * The commands, sent to the printer byte for byte: as base64 (`data`), or as `text` with one byte
 * for each character, so each character must be one of the first 256 (`\x1b` is ESC).
 */
const rawCommands = z
  .object({
    language: z.enum(RAW_LANGUAGES),
    data: z.string().max(MAX_DOCUMENT_CHARS).optional(),
    text: z.string().max(MAX_HTML_CHARS).optional(),
  })
  .transform((raw, context) => {
    if ((raw.data === undefined) === (raw.text === undefined)) {
      context.addIssue({ code: 'custom', message: 'give the commands as data (base64) or as text, one of the two' });
      return z.NEVER;
    }
    let bytes: Uint8Array | null;
    if (raw.text !== undefined) {
      const wide = [...raw.text].find((char) => char.codePointAt(0)! > 0xff);
      if (wide) {
        context.addIssue({ code: 'custom', path: ['text'], message: `"${wide}" is not one byte: send the commands encoded, as data in base64` });
        return z.NEVER;
      }
      bytes = new Uint8Array(Buffer.from(raw.text, 'latin1'));
    } else bytes = fromBase64(raw.data!);
    if (!bytes || bytes.length === 0) {
      context.addIssue({ code: 'custom', path: [raw.text === undefined ? 'data' : 'text'], message: raw.text === undefined ? 'not base64' : 'no commands' });
      return z.NEVER;
    }
    return { language: raw.language, bytes };
  });

/** The printer's own commands, sent as they are: receipts an app lays out itself, labels, a dot-matrix form. */
export const rawJob = z
  .object({
    title: jobTitle,
    raw: rawCommands,
    copies,
    printer: printerName,
  })
  .superRefine((job, context) => {
    if (!job.printer && rawDestination(job.raw.language) === null) {
      context.addIssue({ code: 'custom', path: ['printer'], message: `${LANGUAGE_NAMES[job.raw.language]} commands print only on a printer the job names` });
    }
  });
export type RawJob = z.input<typeof rawJob>;
export type PrintedRawJob = z.output<typeof rawJob>;

/* ----------------------------------- printers ----------------------------------- */

/** `windows` and `cups`: a printer the computer knows, on Windows, and on macOS or Linux. */
export const PRINTER_KINDS = ['windows', 'cups', 'network', 'folder'] as const;
export type PrinterKind = (typeof PRINTER_KINDS)[number];

export const PRINTER_KIND_LABELS: Record<PrinterKind, string> = {
  windows: 'Printer on this computer',
  cups: 'Printer on this computer',
  network: 'Receipt printer on the network',
  folder: 'Saved to a folder (no printer)',
};

/** What this version does, beyond printing the lines every version prints. An app checks before it sends. */
export const FEATURES = ['lines', 'pdf', 'image', 'html', 'printers', 'page-options', 'raw', 'drawer', 'printer-status'] as const;
export type Feature = (typeof FEATURES)[number];

/** What `GET /status` answers. */
export interface AgentStatus {
  agent: typeof AGENT_NAME;
  version: string;
  protocol: number;
  features: Feature[];
  /**
   * Where jobs laid out as lines print, and ESC/POS commands. `escpos`: it takes ESC/POS commands
   * (a receipt printer); `drawer`: a cash drawer is plugged into it.
   */
  printer: { kind: PrinterKind; name: string; escpos: boolean; drawer: boolean };
  /** Where documents print. */
  pages: { kind: PrinterKind; name: string };
  /** Where label printers' commands print; null when none is set up. */
  labels: { kind: PrinterKind; name: string; language: LabelLanguage } | null;
}

/** What `GET /printers` answers. */
export interface PrinterList {
  printers: { name: string; default: boolean }[];
  printer: AgentStatus['printer'];
  pages: AgentStatus['pages'];
  labels: AgentStatus['labels'];
}

/* ------------------------------- printer status ------------------------------- */

/** What can be wrong with a printer, as far as it tells. */
export const PRINTER_PROBLEMS = ['not-found', 'offline', 'paused', 'paper-out', 'paper-jam', 'cover-open', 'ribbon-out', 'ink-out', 'output-full', 'error', 'paper-low', 'ink-low'] as const;
export type PrinterProblem = (typeof PRINTER_PROBLEMS)[number];
/** Problems that do not stop it printing yet. */
export const PRINTER_WARNINGS: readonly PrinterProblem[] = ['paper-low', 'ink-low'];

/** What `GET /printer-status` answers. */
export interface PrinterCondition {
  printer: { kind: PrinterKind; name: string };
  /** Whether it can print now, as far as it tells; null when it does not say. */
  ready: boolean | null;
  problems: PrinterProblem[];
  /** Jobs waiting in the computer's print queue for it; null for a printer without one (on the network, a folder). */
  jobs: number | null;
  /** In words, for the person at the computer. */
  message: string;
}

/**
 * In the answer to a job a printer on the computer took while it cannot print (switched off, out
 * of paper): the job waits in the computer's print queue, and prints once the printer can.
 */
export interface PrintWaiting {
  problems: PrinterProblem[];
  /** Why, and that the job waits, in words for the person at the computer. */
  message: string;
}

/** What a job that went to the printer answers. */
export interface PrintAnswer {
  ok: true;
  /** Present when the printer cannot print it yet. */
  waiting?: PrintWaiting;
}

/** A page to check the printer with. */
export function testPrintJob(printedAt: string): PrintJob {
  return {
    title: 'Test page',
    lines: [
      { kind: 'text', text: 'Koshi webPrint', align: 'center', bold: true, large: true },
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
