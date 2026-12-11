/**
 * Windows PowerShell, which does the printing on a Windows printer, and the scripts Koshi webPrint
 * carries inside itself for it.
 */
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { removeQuietly, runFolder } from './temp';

/** A job that did not print, in words the person at the computer can act on. */
export class PrintError extends Error {}

let scriptFolder: string | null = null;
const written = new Map<string, string>();

/**
 * A script written out once per run, from the text the packaged program carries inside itself;
 * again should it have gone (Windows clears old temporary files while Koshi webPrint runs on).
 */
export function scriptFile(name: string, text: string): string {
  let path = written.get(name);
  if (!path || !existsSync(path)) {
    if (!scriptFolder || !existsSync(scriptFolder)) {
      scriptFolder = runFolder();
      written.clear();
    }
    path = join(scriptFolder, name);
    writeFileSync(path, text);
    written.set(name, path);
  }
  return path;
}

/** Removes this run's scripts: as Koshi webPrint, or a command of it, ends. */
export function removeScripts(): void {
  if (scriptFolder) removeQuietly(scriptFolder);
  scriptFolder = null;
  written.clear();
}
process.on('exit', removeScripts);

type Child = ReturnType<typeof Bun.spawn>;

/** How long what a program wrote is still read once it has ended: a program it started may hold its output open. */
const OUTPUT_GRACE_MS = 2000;

async function readAll(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<string> {
  const chunks: Uint8Array[] = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
    }
  } catch {
    // Cancelled, or the pipe broke: what came is what there is.
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Waits for a program to end and reads what it wrote; null when it took longer than `timeoutMs`,
 * and it is stopped. Neither waits on a program it started and left running (a printer driver's
 * helper, say) that holds its output open: the time still runs out, and once the program itself
 * has ended its output is read for a moment more, then let go.
 */
export async function finish(child: Child, timeoutMs: number): Promise<{ out: string; err: string; code: number } | null> {
  const readers = [(child.stdout as ReadableStream<Uint8Array>).getReader(), (child.stderr as ReadableStream<Uint8Array>).getReader()] as const;
  const letGo = () => readers.forEach((reader) => void reader.cancel().catch(() => undefined));
  const [out, err] = readers.map(readAll) as [Promise<string>, Promise<string>];
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // Ended already.
      }
      resolve(null);
    }, timeoutMs);
  });
  try {
    const code = await Promise.race([child.exited, timedOut]);
    if (code === null) {
      letGo();
      return null;
    }
    const grace = setTimeout(letGo, OUTPUT_GRACE_MS);
    try {
      return { out: await out, err: await err, code };
    } finally {
      clearTimeout(grace);
    }
  } finally {
    clearTimeout(timer);
  }
}

/** Runs Windows PowerShell without a window. A failure is said by its first error line, or else by `stopped`. */
export async function runPowerShell(args: readonly string[], timeoutMs: number, env?: Record<string, string>, stopped = 'Printing stopped unexpectedly'): Promise<string> {
  let child: Child;
  try {
    child = Bun.spawn(['powershell.exe', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', ...args], {
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
      windowsHide: true,
      env: env ? { ...process.env, ...env } : undefined,
    });
  } catch {
    throw new PrintError('Windows PowerShell could not be started, so nothing can be printed on a Windows printer from this computer.');
  }
  const result = await finish(child, timeoutMs);
  if (!result) throw new PrintError(`${stopped}: it took longer than ${Math.round(timeoutMs / 1000)} seconds.`);
  if (result.code !== 0) throw new PrintError(result.err.trim().split(/\r?\n/)[0] || `${stopped} (code ${result.code}).`);
  return result.out;
}
