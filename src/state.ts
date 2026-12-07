/**
 * The agent's setup while it runs. Requests read it each time, so a change made on the settings
 * page applies to the next receipt, without starting the agent again.
 */
import { agentConfig, writeConfig, type AgentConfig, type AgentConfigInput } from './config';
import { printerFor, type Printer } from './printers';

export interface AgentState {
  readonly config: AgentConfig;
  readonly printer: Printer;
  /** Saves a changed setup and starts using it. The port stays as it is until the agent starts again. */
  update: (change: (current: AgentConfig) => AgentConfigInput) => AgentConfig;
}

/** State kept in the setup file at `path`. */
export function fileState(path: string, initial: AgentConfig): AgentState {
  return agentState(initial, (next) => writeConfig(path, next));
}

/** State kept however `save` keeps it: in memory unless told otherwise. */
export function agentState(initial: AgentConfig, save: (next: AgentConfigInput) => AgentConfig = (next) => agentConfig.parse(next), makePrinter: (config: AgentConfig['printer']) => Printer = printerFor): AgentState {
  let config = initial;
  let printer = makePrinter(initial.printer);
  return {
    get config() {
      return config;
    },
    get printer() {
      return printer;
    },
    update(change) {
      const next = save({ ...change(config), port: config.port });
      if (JSON.stringify(next.printer) !== JSON.stringify(config.printer)) printer = makePrinter(next.printer);
      config = next;
      return next;
    },
  };
}
