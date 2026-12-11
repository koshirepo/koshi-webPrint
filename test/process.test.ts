import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrintError, removeScripts, scriptFile } from '../src/powershell';
import { runProgram } from '../src/run';
import { processRuns, removeQuietly, sweepTempFolders } from '../src/temp';

const windows = process.platform === 'win32';
/** A program that ends at once, leaving one behind that holds its output open for `seconds`. */
const leavesOneBehind = (seconds: number) =>
  windows ? ['cmd.exe', '/c', `start /b ping -n ${seconds + 1} 127.0.0.1 >nul & echo started`] : ['sh', '-c', `sleep ${seconds} & echo started`];
/** A program that runs for `seconds`, with one it started that outlives it holding its output. */
const hangs = (seconds: number) => (windows ? ['cmd.exe', '/c', `start /b ping -n ${seconds + 1} 127.0.0.1 & ping -n ${seconds + 1} 127.0.0.1 >nul`] : ['sh', '-c', `sleep ${seconds} & sleep ${seconds}`]);

describe('a program Koshi webPrint runs', () => {
  test('that takes too long is given up on in time, even when one it started holds its output', async () => {
    const started = Date.now();
    await expect(runProgram(hangs(15), { timeoutMs: 1500, stopped: 'It stopped' })).rejects.toBeInstanceOf(PrintError);
    expect(Date.now() - started).toBeLessThan(6000);
  }, 20_000);

  test('that ends is answered soon, even when one it started holds its output', async () => {
    const started = Date.now();
    const result = await runProgram(leavesOneBehind(15), { timeoutMs: 20_000 });
    expect(result.code).toBe(0);
    expect(result.out).toContain('started');
    expect(Date.now() - started).toBeLessThan(6000);
  }, 20_000);

  test('is read to its end when it ends as usual', async () => {
    const result = await runProgram(windows ? ['cmd.exe', '/c', 'echo one& echo two 1>&2& exit 3'] : ['sh', '-c', 'echo one; echo two >&2; exit 3']);
    expect(result).toMatchObject({ code: 3 });
    expect(result.out.trim()).toBe('one');
    expect(result.err.trim()).toBe('two');
  });
});

describe('the temporary folder', () => {
  const folder = mkdtempSync(join(tmpdir(), 'kwp-sweep-test-'));
  afterAll(() => rmSync(folder, { recursive: true, force: true }));

  test('is swept of what ended runs left, and never of what a running one uses', () => {
    const now = Date.now();
    const hour = 60 * 60_000;
    const make = (name: string, ageMs: number) => {
      const path = join(folder, name);
      mkdirSync(path);
      writeFileSync(join(path, 'job.json'), '{}');
      const at = new Date(now - ageMs);
      utimesSync(path, at, at);
      return path;
    };
    const running = new Set([4242]);
    const ended = make('koshi-webprint-run1111-AbC123', 2 * hour);
    // Another Koshi webPrint, on another port, still running: its scripts stay, however old.
    const another = make('koshi-webprint-run4242-DeF456', 30 * 24 * hour);
    const mine = make(`koshi-webprint-run${process.pid}-GhI789`, 30 * 24 * hour);
    const oldJob = make('koshi-webprint-job-XyZ789', 2 * hour);
    const job = make('koshi-webprint-doc-Now111', 5 * 60_000);
    // A version before 0.8 names its scripts' folder without its process, and may be running yet.
    const legacy = make('koshi-webprint-Legacy', 3 * 24 * hour);
    const legacyGone = make('koshi-webprint-Ancient', 8 * 24 * hour);
    const someoneElses = make('another-app-Old999', 30 * 24 * hour);
    expect(sweepTempFolders(folder, now, (pid) => running.has(pid))).toBe(3);
    expect(Object.fromEntries(Object.entries({ ended, another, mine, oldJob, job, legacy, legacyGone, someoneElses }).map(([name, path]) => [name, existsSync(path)]))).toEqual({
      ended: false,
      another: true,
      mine: true,
      oldJob: false,
      job: true,
      legacy: true,
      legacyGone: false,
      someoneElses: true,
    });
  });

  test('tells a running process from one that has ended', () => {
    expect(processRuns(process.pid)).toBe(true);
    expect(processRuns(2 ** 22 + 12345)).toBe(false);
  });

  test('a folder is removed without failing, there or not', () => {
    const path = join(folder, 'gone');
    mkdirSync(path);
    removeQuietly(path);
    removeQuietly(path);
    expect(existsSync(path)).toBe(false);
  });

  test('a script is written again when it has gone, and removed as the run ends', () => {
    const first = scriptFile('test.ps1', 'Write-Output 1');
    rmSync(first);
    const again = scriptFile('test.ps1', 'Write-Output 1');
    expect(existsSync(again)).toBe(true);
    expect(again).toContain(`koshi-webprint-run${process.pid}-`);
    removeScripts();
    expect(existsSync(again)).toBe(false);
  });
});
