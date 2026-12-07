/**
 * The computer Koshi webPrint runs on: Windows, macOS or Linux. Printing on a printer the computer
 * knows goes through Windows' own printing on Windows, and through CUPS on macOS and Linux, which
 * both print with it.
 */
export type Platform = 'windows' | 'macos' | 'linux';

export function platformOf(name: NodeJS.Platform = process.platform): Platform {
  return name === 'win32' ? 'windows' : name === 'darwin' ? 'macos' : 'linux';
}

export const PLATFORM: Platform = platformOf();

/** What a printer the computer knows is called in a setup and in what Koshi webPrint answers. */
export type LocalKind = 'windows' | 'cups';
export const localKindOf = (platform: Platform): LocalKind => (platform === 'windows' ? 'windows' : 'cups');
export const LOCAL_KIND: LocalKind = localKindOf(PLATFORM);

export const OS_NAMES: Record<Platform, string> = { windows: 'Windows', macos: 'macOS', linux: 'Linux' };
export const OS_NAME = OS_NAMES[PLATFORM];
