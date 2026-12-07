/**
 * Koshi webPrint's setup while it runs. Requests read it each time, so a change made on the
 * settings page applies to the next job, without starting Koshi webPrint again.
 */
import { agentConfig, pagePrinterOf, writeConfig, type AgentConfig, type AgentConfigInput, type LabelPrinterConfig, type PagePrinterConfig } from './config';
import { labelPrinterFor, pagePrinterFor, printerFor, type Printer } from './printers';

export interface AgentState {
  readonly config: AgentConfig;
  /** Where jobs laid out as lines print, and ESC/POS commands. */
  readonly printer: Printer;
  /** Where documents print. */
  readonly pages: Printer;
  /** Where label printers' commands print; null when none is set up. */
  readonly labels: Printer | null;
  /** Saves a changed setup and starts using it. The port stays as it is until Koshi webPrint starts again. */
  update: (change: (current: AgentConfig) => AgentConfigInput) => AgentConfig;
}

/** State kept in the setup file at `path`. */
export function fileState(path: string, initial: AgentConfig): AgentState {
  return agentState(initial, (next) => writeConfig(path, next));
}

export interface PrinterMakers {
  printer?: (config: AgentConfig['printer']) => Printer;
  pages?: (config: PagePrinterConfig) => Printer;
  labels?: (config: LabelPrinterConfig) => Printer;
}

/** State kept however `save` keeps it: in memory unless told otherwise. */
export function agentState(initial: AgentConfig, save: (next: AgentConfigInput) => AgentConfig = (next) => agentConfig.parse(next), makers: PrinterMakers = {}): AgentState {
  const { printer: makePrinter = printerFor, pages: makePagePrinter = pagePrinterFor, labels: makeLabelPrinter = labelPrinterFor } = makers;
  const labelsOf = (config: AgentConfig) => (config.labels ? makeLabelPrinter(config.labels) : null);
  let config = initial;
  let printer = makePrinter(initial.printer);
  let pages = makePagePrinter(pagePrinterOf(initial));
  let labels = labelsOf(initial);
  const changed = (a: unknown, b: unknown) => JSON.stringify(a) !== JSON.stringify(b);
  return {
    get config() {
      return config;
    },
    get printer() {
      return printer;
    },
    get pages() {
      return pages;
    },
    get labels() {
      return labels;
    },
    update(change) {
      const next = save({ ...change(config), port: config.port });
      if (changed(next.printer, config.printer)) printer = makePrinter(next.printer);
      if (changed(pagePrinterOf(next), pagePrinterOf(config))) pages = makePagePrinter(pagePrinterOf(next));
      if (changed(next.labels, config.labels)) labels = labelsOf(next);
      config = next;
      return next;
    },
  };
}
