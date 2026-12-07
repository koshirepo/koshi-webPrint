/**
 * What Print Companion accepts and answers: the contract with every web app that prints through it.
 * PROTOCOL.md says the same for people; `client/print-companion.ts` is a ready client for apps.
 *
 * A web app sends a document already laid out: as lines (a receipt, a slip), or as a finished PDF,
 * picture or web page (a certificate, a report). The companion only puts it on paper (a page
 * printer, a receipt roll, a file), so how a document looks is the app's to decide, and changes to
 * it never need a new companion on every computer.
 *
 * `PROTOCOL` is raised only when something an older app relies on changes. What is added, such as
 * a new kind of document, is announced in the status's `features` instead.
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

/** A file as base64, plain or as a `data:` address (what `FileReader.readAsDataURL` gives). */
const fileData = (what: string, check: (bytes: Uint8Array) => boolean) =>
  z
    .string()
    .max(MAX_DOCUMENT_CHARS)
    .transform((text, context) => {
      const base64 = text.replace(/^data:[^,]*;base64,/, '').replace(/\s+/g, '');
      const bytes = /^[A-Za-z0-9+/]+={0,2}$/.test(base64) ? new Uint8Array(Buffer.from(base64, 'base64')) : null;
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

/* ----------------------------------- printers ----------------------------------- */

export const PRINTER_KINDS = ['windows', 'network', 'folder'] as const;
export type PrinterKind = (typeof PRINTER_KINDS)[number];

export const PRINTER_KIND_LABELS: Record<PrinterKind, string> = {
  windows: 'Printer on this computer',
  network: 'Receipt printer on the network',
  folder: 'Saved to a folder (no printer)',
};

/** What this companion prints, beyond the lines every version does. An app checks before it sends. */
export const FEATURES = ['lines', 'pdf', 'image', 'html', 'printers', 'page-options'] as const;
export type Feature = (typeof FEATURES)[number];

/** What `GET /status` answers. */
export interface AgentStatus {
  agent: typeof AGENT_NAME;
  version: string;
  protocol: number;
  features: Feature[];
  /** Where jobs laid out as lines print. */
  printer: { kind: PrinterKind; name: string };
  /** Where documents print. */
  pages: { kind: PrinterKind; name: string };
}

/** What `GET /printers` answers. */
export interface PrinterList {
  printers: { name: string; default: boolean }[];
  printer: AgentStatus['printer'];
  pages: AgentStatus['pages'];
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
