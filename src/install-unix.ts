/**
 * Installing the agent for one user on macOS and on Linux, the way each installs a program for
 * one user, with no administrator:
 *
 * - macOS: the program in `~/Library/Application Support/Koshi webPrint`, a LaunchAgent that starts
 *   it at every sign-in, and an app in `~/Applications` that opens its settings page.
 * - Linux: the program in `~/.local/share/koshi-webprint`, an autostart entry that starts it at
 *   every sign-in to the desktop, and an entry in the applications menu that opens its settings.
 *
 * `KOSHI_WEBPRINT_SANDBOX` puts all of it under one folder, and then nothing is handed to launchd.
 */
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { posix } from 'node:path';
import iconPath from '../assets/icon-256.png' with { type: 'file' };
import { readConfig, writeConfig } from './config';
import { icnsFromPngs } from './icns';
import { ensureRunning, InstallError, OWN_FILES, removeIfEmpty, samePath, waitForAgent, type InstallOptions, type Places } from './install';
import { PLATFORM, type Platform } from './platform';
import { firstLine, runProgram } from './run';

const APP = 'Koshi webPrint';
const SLUG = 'koshi-webprint';
/** The LaunchAgent's label on macOS, and the name of the desktop entries on Linux. */
const MAC_LABEL = 'com.koshi.webprint';

/* --------------------------------- where it goes --------------------------------- */

export function unixPlaces(env: Record<string, string | undefined>, platform: Exclude<Platform, 'windows'>): Places {
  const home = env.HOME ?? '';
  const sandbox = env.KOSHI_WEBPRINT_SANDBOX;
  const join = posix.join;
  if (platform === 'macos') {
    const programDir = sandbox ? join(sandbox, 'Programs', APP) : join(home, 'Library', 'Application Support', APP);
    return {
      name: APP,
      uninstallId: MAC_LABEL,
      programDir,
      exe: join(programDir, SLUG),
      shortcut: sandbox ? join(sandbox, 'Applications', `${APP}.app`) : join(home, 'Applications', `${APP}.app`),
      registryRoot: '',
      autostart: sandbox ? join(sandbox, 'LaunchAgents', `${MAC_LABEL}.plist`) : join(home, 'Library', 'LaunchAgents', `${MAC_LABEL}.plist`),
    };
  }
  const data = env.XDG_DATA_HOME || join(home, '.local', 'share');
  const settings = env.XDG_CONFIG_HOME || join(home, '.config');
  const programDir = sandbox ? join(sandbox, 'Programs', SLUG) : join(data, SLUG);
  return {
    name: APP,
    uninstallId: SLUG,
    programDir,
    exe: join(programDir, SLUG),
    shortcut: sandbox ? join(sandbox, 'applications', `${SLUG}.desktop`) : join(data, 'applications', `${SLUG}.desktop`),
    registryRoot: '',
    autostart: sandbox ? join(sandbox, 'autostart', `${SLUG}.desktop`) : join(settings, 'autostart', `${SLUG}.desktop`),
    icon: join(programDir, `${SLUG}.png`),
  };
}

/* ------------------------------ what it writes ------------------------------ */

const xml = (text: string) => text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

/** The program and its arguments for a command, with the setup file when it was named. */
export const commandLine = (exe: string, command: string, configPath: string | null): string[] => [exe, command, ...(configPath ? ['--config', configPath] : [])];

/** The LaunchAgent that starts it when the user signs in to macOS. */
export function launchAgentPlist(places: Places, configPath: string | null): string {
  const args = commandLine(places.exe, 'run', configPath)
    .map((arg) => `    <string>${xml(arg)}</string>`)
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xml(places.uninstallId)}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>LimitLoadToSessionType</key>
  <string>Aqua</string>
</dict>
</plist>
`;
}

/**
 * An argument as a desktop entry's `Exec` takes it: as it is when that is safe, else in double
 * quotes, with `"`, `` ` ``, `$` and `\` escaped; `%` is doubled either way.
 */
export const desktopQuote = (arg: string): string =>
  /^[\w./:=@+-]+$/.test(arg) ? arg : `"${arg.replace(/["`$\\]/g, (char) => `\\${char}`).replace(/%/g, '%%')}"`;

/** A Linux desktop entry: the one that starts it at sign-in, or the one in the menu that opens its settings. */
export function desktopEntry(places: Places, use: 'autostart' | 'menu', configPath: string | null): string {
  const exec = commandLine(places.exe, use === 'autostart' ? 'run' : 'settings', configPath).map(desktopQuote).join(' ');
  const lines = [
    '[Desktop Entry]',
    'Type=Application',
    `Name=${APP}`,
    use === 'autostart' ? 'Comment=Prints from web apps on this computer, with no print dialog' : 'Comment=Choose the printers, and the sites that may print',
    `Exec=${exec}`,
    ...(places.icon ? [`Icon=${places.icon}`] : []),
    'Terminal=false',
    ...(use === 'autostart' ? ['NoDisplay=true', 'X-GNOME-Autostart-enabled=true'] : ['Categories=Utility;Settings;']),
  ];
  return `${lines.join('\n')}\n`;
}

/** A word for a POSIX shell, in single quotes. */
export const shQuote = (arg: string): string => `'${arg.replace(/'/g, `'\\''`)}'`;

/** The files of the app in `~/Applications` that opens the settings page, by their place in it. */
export function settingsApp(places: Places, configPath: string | null, version: string, icon: Uint8Array): Record<string, { data: string | Uint8Array; mode: number }> {
  const info = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>${APP}</string>
  <key>CFBundleDisplayName</key><string>${APP}</string>
  <key>CFBundleIdentifier</key><string>${MAC_LABEL}.settings</string>
  <key>CFBundleExecutable</key><string>${APP}</string>
  <key>CFBundleIconFile</key><string>icon</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>${xml(version)}</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
</dict>
</plist>
`;
  const launcher = `#!/bin/sh\nexec ${commandLine(places.exe, 'settings', configPath).map(shQuote).join(' ')}\n`;
  return {
    'Contents/Info.plist': { data: info, mode: 0o644 },
    [`Contents/MacOS/${APP}`]: { data: launcher, mode: 0o755 },
    'Contents/Resources/icon.icns': { data: icnsFromPngs([{ size: 256, png: icon }]), mode: 0o644 },
  };
}

/* ------------------------------ by hand ------------------------------ */

const sandboxed = () => Boolean(process.env.KOSHI_WEBPRINT_SANDBOX);
const launchDomain = () => `gui/${process.getuid?.() ?? 0}`;

function writeFile(path: string, data: string | Uint8Array, mode = 0o644): void {
  mkdirSync(posix.dirname(path), { recursive: true });
  writeFileSync(path, data);
  chmodSync(path, mode);
}

/** The processes running the installed program, but never this one: from /proc on Linux, from `ps` on macOS. */
async function runningCopies(exe: string): Promise<number[]> {
  if (PLATFORM === 'linux' && existsSync('/proc')) {
    const pids: number[] = [];
    for (const entry of readdirSync('/proc')) {
      const pid = Number(entry);
      if (!Number.isInteger(pid) || pid === process.pid) continue;
      try {
        if (readFileSync(`/proc/${entry}/cmdline`, 'utf8').split('\0')[0] === exe) pids.push(pid);
      } catch {
        // Ended meanwhile, or another user's.
      }
    }
    return pids;
  }
  const { out, code } = await runProgram(['ps', '-axo', 'pid=,command='], { timeoutMs: 10_000 }).catch(() => ({ out: '', code: 1 }));
  if (code !== 0) return [];
  const pids: number[] = [];
  for (const line of out.split('\n')) {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const command = match[2]!;
    if (pid !== process.pid && (command === exe || command.startsWith(`${exe} `))) pids.push(pid);
  }
  return pids;
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Stops the installed agent, if it runs: from launchd's hands on macOS, then any copy still running. */
async function stopInstalled(places: Places): Promise<void> {
  if (PLATFORM === 'macos' && !sandboxed()) await runProgram(['launchctl', 'bootout', `${launchDomain()}/${places.uninstallId}`]).catch(() => undefined);
  for (const pid of await runningCopies(places.exe)) {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      continue;
    }
    for (let waited = 0; waited < 5000 && alive(pid); waited += 100) await Bun.sleep(100);
    if (alive(pid)) process.kill(pid, 'SIGKILL');
  }
}

/** Starts the agent on its own, apart from this process. */
export function startAgent(exe: string, configPath: string | null): void {
  const [program, ...args] = commandLine(exe, 'run', configPath);
  spawn(program!, args, { detached: true, stdio: 'ignore', cwd: posix.dirname(exe) }).unref();
}

/** Puts the program in place, whole, even over a copy that was running a moment ago. */
function placeProgram(places: Places): void {
  mkdirSync(places.programDir, { recursive: true });
  const fresh = `${places.exe}.new`;
  try {
    // Written anew rather than copied, so nothing of the download (such as macOS's quarantine) comes with it.
    writeFileSync(fresh, readFileSync(process.execPath));
    chmodSync(fresh, 0o755);
    renameSync(fresh, places.exe);
  } catch (error) {
    rmSync(fresh, { force: true });
    throw new InstallError(`Koshi webPrint could not be put in ${places.programDir} (${error instanceof Error ? error.message : String(error)}).`);
  }
}

function writeShortcut(places: Places, configPath: string | null, version: string): void {
  const icon = readFileSync(iconPath);
  if (PLATFORM === 'macos') {
    rmSync(places.shortcut, { recursive: true, force: true });
    for (const [inside, { data, mode }] of Object.entries(settingsApp(places, configPath, version, icon))) writeFile(posix.join(places.shortcut, inside), data, mode);
  } else {
    if (places.icon) writeFile(places.icon, icon);
    writeFile(places.shortcut, desktopEntry(places, 'menu', configPath));
  }
}

/** Has it start at every sign-in; on macOS launchd starts it now too. */
async function startAtSignIn(places: Places, configPath: string | null): Promise<void> {
  if (PLATFORM === 'macos') {
    writeFile(places.autostart!, launchAgentPlist(places, configPath));
    if (sandboxed()) return;
    const loaded = await runProgram(['launchctl', 'bootstrap', launchDomain(), places.autostart!]);
    if (loaded.code !== 0) throw new InstallError(`macOS did not take Koshi webPrint's start at sign-in (${firstLine(loaded.err) || loaded.code}).`);
  } else writeFile(places.autostart!, desktopEntry(places, 'autostart', configPath));
}

export async function install({ places, configPath, customConfig, version, setup }: InstallOptions): Promise<void> {
  const config = customConfig ? configPath : null;
  if (!samePath(process.execPath, places.exe)) {
    await stopInstalled(places);
    placeProgram(places);
  } else if (setup) {
    await stopInstalled(places);
  }
  writeConfig(configPath, setup ?? readConfig(configPath));
  writeShortcut(places, config, version);
  await startAtSignIn(places, config);
  if (PLATFORM === 'macos' && !sandboxed()) await waitForAgent(readConfig(configPath).port, 10_000);
  await ensureRunning(places, configPath, customConfig);
}

export async function uninstall(places: Places, configPath: string, isDefaultConfig: boolean): Promise<void> {
  if (posix.basename(places.exe) !== SLUG || ![APP, SLUG].includes(posix.basename(places.programDir))) throw new InstallError('That is not where Koshi webPrint is installed.');
  await stopInstalled(places);
  if (places.autostart) rmSync(places.autostart, { force: true });
  rmSync(places.shortcut, { recursive: true, force: true });
  if (isDefaultConfig) {
    for (const file of OWN_FILES) rmSync(posix.join(posix.dirname(configPath), file), { force: true });
    removeIfEmpty(posix.dirname(configPath));
  }
  // A program may delete its own file on macOS and Linux while it runs.
  rmSync(places.exe, { force: true });
  if (places.icon) rmSync(places.icon, { force: true });
  removeIfEmpty(places.programDir);
}

/* ------------------------------ the desktop ------------------------------ */

const hasDesktop = () => PLATFORM === 'macos' || Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);

/** A message on the desktop (osascript on macOS, zenity or kdialog on Linux), or else in the terminal. */
export async function message(text: string, kind: 'info' | 'error' | 'question'): Promise<boolean> {
  if (PLATFORM === 'macos') {
    const buttons = kind === 'question' ? '{"No", "Yes"} default button "Yes"' : '{"OK"} default button "OK"';
    const icon = kind === 'error' ? 'stop' : 'note';
    const script = ['on run argv', `display dialog (item 1 of argv) with title (item 2 of argv) buttons ${buttons} with icon ${icon}`, 'end run'];
    const shown = await runProgram(['osascript', ...script.flatMap((line) => ['-e', line]), text, APP], { timeoutMs: 10 * 60_000 }).catch(() => null);
    if (shown) return /button returned:Yes/.test(shown.out);
  } else if (hasDesktop()) {
    const zenity = await runProgram(['zenity', `--${kind === 'question' ? 'question' : kind === 'error' ? 'error' : 'info'}`, `--title=${APP}`, `--text=${text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}`], { timeoutMs: 10 * 60_000 }).catch(() => null);
    if (zenity && zenity.code !== 127 && !/not found|cannot open display/i.test(zenity.err)) return kind === 'question' && zenity.code === 0;
    const kdialog = await runProgram(['kdialog', '--title', APP, kind === 'question' ? '--yesno' : kind === 'error' ? '--error' : '--msgbox', text], { timeoutMs: 10 * 60_000 }).catch(() => null);
    if (kdialog) return kind === 'question' && kdialog.code === 0;
  }
  if (kind !== 'question') {
    console.error(text);
    return false;
  }
  if (!process.stdin.isTTY) {
    console.error(`${text}\n(Not asked: nobody can answer here. Run it with "install" to install without asking.)`);
    return false;
  }
  return /^y(es)?$/i.test((prompt(`${text}\n[y/N]`) ?? '').trim());
}

export async function openInBrowser(url: string): Promise<void> {
  const opened = await runProgram([PLATFORM === 'macos' ? 'open' : 'xdg-open', url], { timeoutMs: 30_000 }).catch(() => null);
  if (!opened || opened.code !== 0) {
    if (!hasDesktop()) return console.log(`Open ${url} in a browser.`);
    throw new InstallError(`The browser could not be opened. Open ${url} in it.`);
  }
}

/** How to take it away again. */
export const removalHint = (places: Places): string => `To remove it, run this in a terminal: ${shQuote(places.exe)} uninstall`;

