/**
 * The companion's setup while it runs. Requests read it each time, so a change made on the
 * settings page applies to the next job, without starting the companion again.
 */
import { agentConfig, pagePrinterOf, writeConfig, type AgentConfig, type AgentConfigInput, type PagePrinterConfig } from './config';
import { pagePrinterFor, printerFor, type Printer } from './printers';

export interface AgentState {
  readonly config: AgentConfig;
  /** Where jobs laid out as lines print. */
  readonly printer: Printer;
  /** Where documents print. */
  readonly pages: Printer;
  /** Saves a changed setup and starts using it. The port stays as it is until the companion starts again. */
  update: (change: (current: AgentConfig) => AgentConfigInput) => AgentConfig;
}

/** State kept in the setup file at `path`. */
export function fileState(path: string, initial: AgentConfig): AgentState {
  return agentState(initial, (next) => writeConfig(path, next));
}

/** State kept however `save` keeps it: in memory unless told otherwise. */
export function agentState(
  initial: AgentConfig,
  save: (next: AgentConfigInput) => AgentConfig = (next) => agentConfig.parse(next),
  makePrinter: (config: AgentConfig['printer']) => Printer = printerFor,
  makePagePrinter: (config: PagePrinterConfig) => Printer = pagePrinterFor,
): AgentState {
  let config = initial;
  let printer = makePrinter(initial.printer);
  let pages = makePagePrinter(pagePrinterOf(initial));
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
    update(change) {
      const next = save({ ...change(config), port: config.port });
      if (JSON.stringify(next.printer) !== JSON.stringify(config.printer)) printer = makePrinter(next.printer);
      if (JSON.stringify(pagePrinterOf(next)) !== JSON.stringify(pagePrinterOf(config))) pages = makePagePrinter(pagePrinterOf(next));
      config = next;
      return next;
    },
  };
}
