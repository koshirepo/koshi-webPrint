/** Printers for tests: they keep what they are sent and never print, since this computer's printers may be real ones. */
import type { PrintedDocumentJob, PrintedJob, PrintedRawJob, PrinterCondition, PrinterKind } from '../src/protocol';
import type { Printer } from '../src/printers';

export interface Sent {
  printed: (PrintedJob & { on: string })[];
  documents: { job: PrintedDocumentJob; origin: string | null; on: string }[];
  raw: (PrintedRawJob & { on: string })[];
  drawers: string[];
}

export const sentLists = (): Sent => ({ printed: [], documents: [], raw: [], drawers: [] });

export interface FakeOptions {
  kind?: PrinterKind;
  escpos?: boolean;
  drawer?: boolean;
  language?: Printer['language'];
  /** Runs first, to fail a job the way a printer would. */
  print?: Printer['print'];
  printDocument?: Printer['printDocument'];
  printRaw?: Printer['printRaw'];
  condition?: Partial<PrinterCondition>;
  /** Runs each time it is asked how it is. */
  onCondition?: () => Promise<void>;
}

export function fakePrinter(name: string, sent: Sent, options: FakeOptions = {}): Printer {
  const kind = options.kind ?? 'windows';
  return {
    kind,
    name,
    escpos: options.escpos ?? false,
    language: options.language,
    print: async (job) => {
      await options.print?.(job);
      sent.printed.push({ ...job, on: name });
    },
    printDocument: async (job, origin) => {
      await options.printDocument?.(job, origin);
      sent.documents.push({ job, origin, on: name });
    },
    printRaw: async (job) => {
      await options.printRaw?.(job);
      sent.raw.push({ ...job, on: name });
    },
    openDrawer: options.drawer ? async () => void sent.drawers.push(name) : null,
    condition: async () => {
      await options.onCondition?.();
      return { printer: { kind, name }, ready: true, problems: [], jobs: 0, message: `${name} is ready.`, ...options.condition };
    },
  };
}
