/**
 * Windows PowerShell, which does the printing on a Windows printer, and the scripts Koshi webPrint
 * carries inside itself for it.
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** A job that did not print, in words the person at the computer can act on. */
export class PrintError extends Error {}

let scriptFolder: string | null = null;
const written = new Map<string, string>();

/** A script written out once per run, from the text the packaged program carries inside itself. */
export function scriptFile(name: string, text: string): string {
  let path = written.get(name);
  if (!path) {
    scriptFolder ??= mkdtempSync(join(tmpdir(), 'koshi-webprint-'));
    path = join(scriptFolder, name);
    writeFileSync(path, text);
    written.set(name, path);
  }
  return path;
}

/** Runs Windows PowerShell without a window. A failure is said by its first error line, or else by `stopped`. */
export async function runPowerShell(args: readonly string[], timeoutMs: number, env?: Record<string, string>, stopped = 'Printing stopped unexpectedly'): Promise<string> {
  let child: ReturnType<typeof Bun.spawn>;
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
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill();
  }, timeoutMs);
  try {
    const [out, err, code] = await Promise.all([new Response(child.stdout as ReadableStream).text(), new Response(child.stderr as ReadableStream).text(), child.exited]);
    if (timedOut) throw new PrintError(`${stopped}: it took longer than ${Math.round(timeoutMs / 1000)} seconds.`);
    if (code !== 0) throw new PrintError(err.trim().split(/\r?\n/)[0] || `${stopped} (code ${code}).`);
    return out;
  } finally {
    clearTimeout(timer);
  }
}
