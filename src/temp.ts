/**
 * The folders Koshi webPrint keeps for a while in the computer's temporary folder: a job's files
 * while it prints, and the scripts a run of it uses. Each is removed when done with, and what runs
 * that ended abruptly left behind is swept away when Koshi webPrint next starts.
 */
import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const TEMP_PREFIX = 'koshi-webprint-';

/** A new folder of its own: `koshi-webprint-job-…`. */
export const tempFolder = (kind = ''): string => mkdtempSync(join(tmpdir(), `${TEMP_PREFIX}${kind ? `${kind}-` : ''}`));

/** The folder of this run's scripts, named for this process, so that a sweep can tell a running one's from one that has ended. */
export const runFolder = (): string => tempFolder(`run${process.pid}`);

/**
 * Removes a folder and what is in it, without failing: a job that printed has printed, even when
 * something (an antivirus scanner, a printer driver) still holds one of its files. What is left is
 * swept away later.
 */
export function removeQuietly(path: string): void {
  try {
    rmSync(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  } catch {
    // Left for the next sweep.
  }
}

/** Whether a process runs: one that is not allowed to be asked runs too. */
export function processRuns(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as { code?: string }).code === 'EPERM';
  }
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** A job's own folder: no job takes anywhere near an hour. */
const JOB_FOLDERS = ['job-', 'doc-', 'raw-', 'browser-', 'cups-'];

/**
 * Removes what runs of Koshi webPrint left in the temporary folder and no running one uses: a
 * run's scripts once its process has ended (two can run at once, on two ports), a job's files an
 * hour on, and anything else of its after a week (a version before 0.8 named its scripts' folder
 * without its process, and may still be running).
 */
export function sweepTempFolders(folder = tmpdir(), now = Date.now(), runs: (pid: number) => boolean = processRuns): number {
  let removed = 0;
  let names: string[];
  try {
    names = readdirSync(folder);
  } catch {
    return 0;
  }
  for (const name of names) {
    if (!name.startsWith(TEMP_PREFIX)) continue;
    const path = join(folder, name);
    const rest = name.slice(TEMP_PREFIX.length);
    let age: number;
    try {
      const stat = statSync(path);
      if (!stat.isDirectory()) continue;
      age = now - stat.mtimeMs;
    } catch {
      continue;
    }
    const run = rest.match(/^run(\d+)-/);
    const pid = run ? Number(run[1]) : null;
    const stale = pid !== null ? pid !== process.pid && age > MINUTE && !runs(pid) : JOB_FOLDERS.some((kind) => rest.startsWith(kind)) ? age > HOUR : age > 7 * 24 * HOUR;
    if (!stale) continue;
    removeQuietly(path);
    removed += 1;
  }
  return removed;
}
