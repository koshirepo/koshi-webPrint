/**
 * Running another program and reading what it says: CUPS's `lp` and `lpstat` on macOS and Linux,
 * the dialogs and launchers of the desktop.
 */
import { PrintError, finish } from './powershell';

export interface RunOptions {
  timeoutMs?: number;
  env?: Record<string, string>;
  /** What a failure says when the program gives no reason. */
  stopped?: string;
  /** Said when the program is not on this computer at all. */
  missing?: string;
}

export interface RunResult {
  out: string;
  err: string;
  code: number;
}

/**
 * Runs a program to its end, in the C locale so what it says can be read. Throws only when it
 * cannot be started or takes too long; the caller reads its exit code.
 */
export async function runProgram(argv: readonly string[], options: RunOptions = {}): Promise<RunResult> {
  const { timeoutMs = 30_000, env, stopped = 'Printing stopped unexpectedly', missing } = options;
  let child: ReturnType<typeof Bun.spawn>;
  try {
    child = Bun.spawn([...argv], { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', env: { ...process.env, LC_ALL: 'C', LANG: 'C', ...env } });
  } catch {
    throw new PrintError(missing ?? `${argv[0]} could not be started.`);
  }
  const result = await finish(child, timeoutMs);
  if (!result) throw new PrintError(`${stopped}: it took longer than ${Math.round(timeoutMs / 1000)} seconds.`);
  return result;
}

/** Runs a program and answers what it printed; a failure is said by its first error line. */
export async function runOk(argv: readonly string[], options: RunOptions = {}): Promise<string> {
  const { out, err, code } = await runProgram(argv, options);
  if (code !== 0) throw new PrintError(firstLine(err) || firstLine(out) || `${options.stopped ?? 'Printing stopped unexpectedly'} (code ${code}).`);
  return out;
}

export const firstLine = (text: string): string => text.trim().split(/\r?\n/)[0]?.trim() ?? '';
