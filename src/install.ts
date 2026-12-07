/**
 * Installing the agent for one Windows user, the way Windows installs any program for one user,
 * with no administrator: the program in the user's Programs folder, an entry in the Start menu,
 * an entry in Settings > Apps to uninstall it from, and a start at every sign-in.
 *
 * The packaged agent is its own installer: opened from anywhere else, it offers to install itself;
 * opened from where it is installed, it opens its settings page.
 *
 * This is how it goes on Windows; `install-unix.ts` does the same on macOS and Linux.
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmdirSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { oldConfigPath, readConfig, writeConfig, type AgentConfigInput } from './config';
import * as unix from './install-unix';
import { PLATFORM, type Platform } from './platform';
import { runPowerShell } from './powershell';
import { AGENT_HEADER } from './protocol';

/** What the app goes by on Windows: its folder, its program, its entry in Settings > Apps. */
export interface Names {
  app: string;
  exe: string;
  uninstallId: string;
}

const NAMES: Names = { app: 'Koshi webPrint', exe: 'koshi-webprint.exe', uninstallId: 'KoshiWebPrint' };
/** What it went by before 0.6.0. A new install takes the place of one under these names. */
export const OLD_NAMES: Names = { app: 'Print Companion', exe: 'print-companion.exe', uninstallId: 'PrintCompanion' };

export const APP_NAME = NAMES.app;
export const EXE_NAME = NAMES.exe;
const PUBLISHER = 'KSM';

export class InstallError extends Error {}

export interface Places {
  /** Its name in the Start menu, in Settings > Apps and among what starts at sign-in. */
  name: string;
  uninstallId: string;
  programDir: string;
  exe: string;
  shortcut: string;
  /** Holds `Run` (what starts at sign-in) and `Uninstall` (Settings > Apps), on Windows. */
  registryRoot: string;
  /** What starts it at sign-in on macOS (a LaunchAgent) and Linux (an autostart entry). */
  autostart?: string;
  /** Its icon, for Linux's menu. */
  icon?: string;
}

/**
 * Where an install goes, for this Windows user. `KOSHI_WEBPRINT_SANDBOX` puts all of it under one
 * folder and a registry key of its own, to try installing without touching the real places.
 */
export function installPlaces(env: Record<string, string | undefined> = process.env, names: Names = NAMES, platform: Platform = PLATFORM): Places {
  if (platform !== 'windows') return unix.unixPlaces(env, platform);
  const sandbox = env.KOSHI_WEBPRINT_SANDBOX;
  const programs = sandbox ? join(sandbox, 'Programs') : join(env.LOCALAPPDATA ?? '', 'Programs');
  const startMenu = sandbox ? join(sandbox, 'Start Menu') : join(env.APPDATA ?? '', 'Microsoft', 'Windows', 'Start Menu', 'Programs');
  const programDir = join(programs, names.app);
  return {
    name: names.app,
    uninstallId: names.uninstallId,
    programDir,
    exe: join(programDir, names.exe),
    shortcut: join(startMenu, `${names.app}.lnk`),
    registryRoot: sandbox ? `HKCU:\\Software\\${names.app} Sandbox` : 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion',
  };
}

export const samePath = (a: string, b: string): boolean => a.replace(/\//g, '\\').toLowerCase() === b.replace(/\//g, '\\').toLowerCase();

/** The agent's arguments for a command. A Windows path cannot hold a `"`, so quoting is enough. */
export function agentArgs(command: string, configPath: string | null): string {
  return `${command}${configPath ? ` --config "${configPath}"` : ''}`;
}

/** A command line for the installed agent. */
export const agentCommand = (exe: string, command: string, configPath: string | null): string => `"${exe}" ${agentArgs(command, configPath)}`;

export interface RegistryValue {
  key: string;
  name: string;
  value: string | number;
  type: 'String' | 'DWord';
}

/** What the install writes in the registry, all under the user's own part of it. */
export function registryValues(places: Places, version: string, sizeKb: number, configPath: string | null, today = new Date()): RegistryValue[] {
  const app = `${places.registryRoot}\\Uninstall\\${places.uninstallId}`;
  const string = (key: string, name: string, value: string): RegistryValue => ({ key, name, value, type: 'String' });
  const dword = (name: string, value: number): RegistryValue => ({ key: app, name, value, type: 'DWord' });
  return [
    string(`${places.registryRoot}\\Run`, places.name, agentCommand(places.exe, 'run', configPath)),
    string(app, 'DisplayName', places.name),
    string(app, 'DisplayVersion', version),
    string(app, 'Publisher', PUBLISHER),
    string(app, 'DisplayIcon', `${places.exe},0`),
    string(app, 'InstallLocation', places.programDir),
    string(app, 'InstallDate', today.toISOString().slice(0, 10).replace(/-/g, '')),
    string(app, 'UninstallString', agentCommand(places.exe, 'uninstall', configPath)),
    string(app, 'QuietUninstallString', agentCommand(places.exe, 'uninstall --quiet', configPath)),
    dword('NoModify', 1),
    dword('NoRepair', 1),
    dword('EstimatedSize', sizeKb),
  ];
}

/* ------------------------------ Windows, by hand ------------------------------ */

// Every value reaches PowerShell through the environment, so no path or name can change a script.

async function setRegistry(values: RegistryValue[]): Promise<void> {
  await runPowerShell(
    [
      '-Command',
      `foreach ($v in ($env:PC_VALUES | ConvertFrom-Json)) {
        if (-not (Test-Path -LiteralPath $v.key)) { New-Item -Path $v.key -Force | Out-Null }
        New-ItemProperty -LiteralPath $v.key -Name $v.name -Value $v.value -PropertyType $v.type -Force | Out-Null
      }`,
    ],
    30_000,
    { PC_VALUES: JSON.stringify(values) },
    'Koshi webPrint could not be added to Windows',
  );
}

async function removeRegistry(places: Places): Promise<void> {
  await runPowerShell(
    [
      '-Command',
      `Remove-ItemProperty -LiteralPath $env:PC_RUN -Name $env:PC_NAME -ErrorAction SilentlyContinue
      if (Test-Path -LiteralPath $env:PC_APP) { Remove-Item -LiteralPath $env:PC_APP -Recurse -Force }`,
    ],
    30_000,
    { PC_RUN: `${places.registryRoot}\\Run`, PC_NAME: places.name, PC_APP: `${places.registryRoot}\\Uninstall\\${places.uninstallId}` },
    `${places.name} could not be taken out of Windows`,
  );
}

async function createShortcut(places: Places, configPath: string | null): Promise<void> {
  await runPowerShell(
    [
      '-Command',
      `New-Item -ItemType Directory -Force -Path $env:PC_FOLDER | Out-Null
      $link = (New-Object -ComObject WScript.Shell).CreateShortcut($env:PC_LINK)
      $link.TargetPath = $env:PC_EXE
      $link.Arguments = $env:PC_ARGS
      $link.WorkingDirectory = $env:PC_DIR
      $link.IconLocation = "$($env:PC_EXE),0"
      $link.Description = 'Choose the printer and the sites of Koshi webPrint'
      $link.Save()`,
    ],
    30_000,
    { PC_FOLDER: dirname(places.shortcut), PC_LINK: places.shortcut, PC_EXE: places.exe, PC_DIR: places.programDir, PC_ARGS: agentArgs('settings', configPath) },
    'The Start menu entry could not be made',
  );
}

/** Stops the installed agent, if it runs, but never this process. */
async function stopInstalled(places: Places): Promise<void> {
  await runPowerShell(
    [
      '-Command',
      // Kept in a variable: Windows PowerShell ends with code 1 when its last line found nothing.
      `$running = @(Get-Process -Name $env:PC_NAME -ErrorAction SilentlyContinue |
        Where-Object { $_.Path -and $_.Path -ieq $env:PC_EXE -and $_.Id -ne [int]$env:PC_SELF })
      foreach ($p in $running) { $p | Stop-Process -Force; $p.WaitForExit(5000) | Out-Null }`,
    ],
    30_000,
    { PC_NAME: basename(places.exe, '.exe'), PC_EXE: places.exe, PC_SELF: String(process.pid) },
    `The running ${places.name} could not be stopped`,
  );
}

async function startAgent(exe: string, configPath: string | null): Promise<void> {
  if (PLATFORM !== 'windows') return unix.startAgent(exe, configPath);
  await runPowerShell(
    ['-Command', 'Start-Process -FilePath $env:PC_EXE -ArgumentList $env:PC_ARGS -WorkingDirectory $env:PC_DIR'],
    30_000,
    { PC_EXE: exe, PC_ARGS: agentArgs('run', configPath), PC_DIR: dirname(exe) },
    'Koshi webPrint could not be started',
  );
}

/** Opens an address in the default browser. */
export async function openInBrowser(url: string): Promise<void> {
  if (PLATFORM !== 'windows') return unix.openInBrowser(url);
  await runPowerShell(['-Command', 'Start-Process $env:PC_URL'], 30_000, { PC_URL: url }, 'The browser could not be opened');
}

/** A Windows message, in front of everything. A question answers whether Yes was chosen. */
export async function message(text: string, kind: 'info' | 'error' | 'question' = 'info'): Promise<boolean> {
  if (PLATFORM !== 'windows') return unix.message(text, kind);
  const answer = await runPowerShell(
    [
      '-Command',
      `Add-Type -AssemblyName System.Windows.Forms
      $owner = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true; ShowInTaskbar = $false }
      [System.Windows.Forms.MessageBox]::Show($owner, $env:PC_TEXT, $env:PC_TITLE, [System.Windows.Forms.MessageBoxButtons]::$env:PC_BUTTONS, [System.Windows.Forms.MessageBoxIcon]::$env:PC_ICON)`,
    ],
    10 * 60_000,
    { PC_TEXT: text, PC_TITLE: APP_NAME, PC_BUTTONS: kind === 'question' ? 'YesNo' : 'OK', PC_ICON: kind === 'question' ? 'Question' : kind === 'error' ? 'Error' : 'Information' },
  ).catch(() => '');
  return answer.trim() === 'Yes';
}

/* ----------------------------------- running ---------------------------------- */

/** The version of the agent answering on `port`, or `null` when none does. */
export async function runningVersion(port: number): Promise<string | null> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/`, { redirect: 'manual', signal: AbortSignal.timeout(1500) });
    return response.headers.get(AGENT_HEADER);
  } catch {
    return null;
  }
}

export async function waitForAgent(port: number, timeoutMs = 15_000): Promise<string | null> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const version = await runningVersion(port);
    if (version) return version;
    await Bun.sleep(300);
  }
  return null;
}

export const settingsUrl = (port: number, query = ''): string => `http://127.0.0.1:${port}/settings${query}`;

/** How the person takes it away again, in words. */
export const removalHint = (places: Places = installPlaces()): string => (PLATFORM === 'windows' ? 'It can be removed from Settings > Apps.' : unix.removalHint(places));

/** Starts the agent if it does not run, from where it is installed or else this program, and waits for it. */
export async function ensureRunning(places: Places, configPath: string, customConfig: boolean): Promise<void> {
  const { port } = readConfig(configPath);
  if (await runningVersion(port)) return;
  await startAgent(existsSync(places.exe) ? places.exe : process.execPath, customConfig ? configPath : null);
  if (!(await waitForAgent(port))) throw new InstallError(`Koshi webPrint did not start. Another program may be using port ${port}: set it up with another port (setup --port).`);
}

/* ---------------------------------- install ---------------------------------- */

export interface InstallOptions {
  places: Places;
  configPath: string;
  /** The setup file was named with `--config`, so the installed agent is told it too. */
  customConfig: boolean;
  version: string;
  /** A setup to save with the install, from the command line. */
  setup?: AgentConfigInput;
}

/** Installs this program for the Windows user, or puts it in place of an older one, and starts it. */
export async function install({ places, configPath, customConfig, version, setup }: InstallOptions): Promise<void> {
  if (PLATFORM !== 'windows') return unix.install({ places, configPath, customConfig, version, setup });
  const config = customConfig ? configPath : null;
  const former = formerInstall();
  if (former) await replaceFormer(former, configPath, customConfig);
  if (!samePath(process.execPath, places.exe)) {
    await stopInstalled(places);
    mkdirSync(places.programDir, { recursive: true });
    try {
      copyFileSync(process.execPath, places.exe);
    } catch (error) {
      throw new InstallError(`Koshi webPrint could not be put in ${places.programDir} (${error instanceof Error ? error.message : String(error)}). Close it if it is open, and try again.`);
    }
  } else if (setup) {
    // A new setup for the agent that runs: start it again to use it.
    await stopInstalled(places);
  }
  writeConfig(configPath, setup ?? readConfig(configPath));
  await setRegistry(registryValues(places, version, Math.ceil(statSync(places.exe).size / 1024), config));
  await createShortcut(places, config);
  await ensureRunning(places, configPath, customConfig);
}

/* --------------------------------- uninstall --------------------------------- */

export const OWN_FILES = ['koshi-webprint.json', 'koshi-webprint.log', 'koshi-webprint.log.old'];
const OLD_FILES = ['print-companion.json', 'print-companion.log', 'print-companion.log.old'];

/** Removes the folder if nothing else is left in it. */
export function removeIfEmpty(folder: string): void {
  try {
    if (readdirSync(folder).length === 0) rmdirSync(folder);
  } catch {
    // Gone already, or not ours to empty.
  }
}

/**
 * Stops the agent and takes away everything the install made. The setup goes too, when it is in
 * its usual place. A program cannot delete itself while it runs, so when this is the installed
 * program, Windows deletes it a moment after it ends.
 */
export async function uninstall(places: Places, configPath: string, isDefaultConfig: boolean): Promise<void> {
  if (PLATFORM !== 'windows') return unix.uninstall(places, configPath, isDefaultConfig);
  if (basename(places.exe) !== EXE_NAME || basename(places.programDir) !== APP_NAME) throw new InstallError('That is not where Koshi webPrint is installed.');
  await stopInstalled(places);
  await removeRegistry(places);
  rmSync(places.shortcut, { force: true });
  if (isDefaultConfig) {
    for (const file of OWN_FILES) rmSync(join(dirname(configPath), file), { force: true });
    removeIfEmpty(dirname(configPath));
  }
  if (samePath(process.execPath, places.exe)) {
    const later = `/c ping -n 3 127.0.0.1 >nul & del /f /q "${places.exe}" & rmdir "${places.programDir}"`;
    await runPowerShell(['-Command', 'Start-Process -FilePath cmd.exe -ArgumentList $env:PC_LATER -WindowStyle Hidden'], 30_000, { PC_LATER: later });
  } else {
    rmSync(places.exe, { force: true });
    removeIfEmpty(places.programDir);
  }
}

/* ------------------------------- the old name -------------------------------- */

/** An install from before 0.6.0, when the app was called Print Companion, or `null` when there is none. */
export function formerInstall(env: Record<string, string | undefined> = process.env): Places | null {
  if (PLATFORM !== 'windows') return null;
  const old = installPlaces(env, OLD_NAMES);
  return existsSync(old.exe) ? old : null;
}

/**
 * Takes the place of Print Companion: stops it, keeps its setup (the printers, and the sites
 * allowed to print) when there is none under the new name yet, and takes the old program, its
 * Start menu entry and its entries in the registry away.
 */
async function replaceFormer(old: Places, configPath: string, customConfig: boolean): Promise<void> {
  await stopInstalled(old);
  const oldConfig = oldConfigPath();
  if (!customConfig && existsSync(oldConfig)) {
    if (!existsSync(configPath)) {
      mkdirSync(dirname(configPath), { recursive: true });
      copyFileSync(oldConfig, configPath);
    }
    for (const file of OLD_FILES) rmSync(join(dirname(oldConfig), file), { force: true });
    removeIfEmpty(dirname(oldConfig));
  }
  await removeRegistry(old);
  rmSync(old.shortcut, { force: true });
  try {
    rmSync(old.exe, { force: true });
    removeIfEmpty(old.programDir);
  } catch {
    // Still held by Windows a moment after it stopped. It no longer starts, so it does no harm.
  }
}
