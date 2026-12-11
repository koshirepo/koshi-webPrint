/**
 * How the agent is set up: which sites may print through it, and on what. Kept in a small JSON
 * file in the Windows user's local app data, written by `koshi-webprint setup`.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { LABEL_LANGUAGES } from './protocol';
import { LOCAL_KIND, PLATFORM, type Platform } from './platform';

/** A printer this computer knows: `windows` on Windows, `cups` on macOS and Linux. */
const localKind = z.enum(['windows', 'cups']);
export const isLocal = (kind: string): kind is 'windows' | 'cups' => kind === 'windows' || kind === 'cups';

export const DEFAULT_PORT = 17777;
/** Characters across an 80 mm roll in the printer's normal font. A 58 mm roll takes 32. */
export const DEFAULT_COLUMNS = 48;

/**
 * Names under which anyone can have a site of their own, so a star in front of one would cover
 * the sites of many owners: hosting services, and the second levels of countries' names. Top-level
 * names (`com`, `in`) are refused for having no dot.
 */
const SHARED_NAMES = new Set([
  'github.io', 'gitlab.io', 'pages.dev', 'workers.dev', 'netlify.app', 'vercel.app', 'web.app', 'firebaseapp.com', 'appspot.com',
  'herokuapp.com', 'azurewebsites.net', 'azurestaticapps.net', 'cloudfront.net', 'amazonaws.com', 'onrender.com', 'fly.dev',
  'railway.app', 'glitch.me', 'repl.co', 'replit.app', 'surge.sh', 'ngrok.io', 'ngrok-free.app', 'ngrok.app', 'trycloudflare.com',
  'blogspot.com', 'wordpress.com', 'wixsite.com', 'myshopify.com', '000webhostapp.com', 'deno.dev', 'codeberg.page',
]);
const COUNTRY_SECOND_LEVELS = new Set(['ac', 'co', 'com', 'edu', 'gen', 'gov', 'firm', 'ind', 'mil', 'ne', 'net', 'nic', 'or', 'org', 'res', 'sch']);

/** Whether a star in front of `host` would let any number of unrelated sites print. */
function sharedByMany(host: string): boolean {
  // Every name on this computer is the person's own: `http://*.localhost` serves an app's tenants while it is built.
  if (host === 'localhost') return false;
  const labels = host.split('.');
  if (labels.length < 2 || /^\d+$/.test(labels.at(-1)!) || host.startsWith('[')) return true;
  if (SHARED_NAMES.has(host)) return true;
  return labels.length === 2 && labels[1]!.length === 2 && COUNTRY_SECOND_LEVELS.has(labels[0]!);
}

const WILDCARD = /^(https?):\/\/\*\.([^/\s*]+)\/?$/i;

/** Whether `raw` is a site with a star in front of a name many owners have sites under, such as `https://*.com`. */
export function wildcardTooWide(raw: string): boolean {
  const wildcard = raw.trim().match(WILDCARD);
  if (!wildcard) return false;
  try {
    return sharedByMany(new URL(`${wildcard[1]}://${wildcard[2]}`).hostname);
  } catch {
    return false;
  }
}

/**
 * A site as the browser names it when it asks to print: `https://app.example.com`. A star
 * stands for any one name in front, `https://*.example.com`, so one setup serves every tenant of
 * a deployment; not in front of a name many owners have sites under (`*.com`, `*.github.io`).
 * Anything after the address (a path) is dropped.
 */
export function normalizeSite(raw: string): string | null {
  const text = raw.trim();
  const wildcard = text.match(WILDCARD);
  if (wildcard) {
    if (wildcardTooWide(text)) return null;
    const rest = normalizeSite(`${wildcard[1]}://${wildcard[2]}`);
    return rest ? rest.replace('://', '://*.') : null;
  }
  try {
    const url = new URL(text);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    if (url.username || url.password) return null;
    return url.origin;
  } catch {
    return null;
  }
}

/** Whether a page at `origin` may print. */
export function siteAllowed(origin: string | null | undefined, sites: readonly string[]): boolean {
  if (!origin || normalizeSite(origin) !== origin) return false;
  const { protocol, host } = new URL(origin);
  return sites.some((site) => {
    if (!site.includes('://*.')) return site === origin;
    const [scheme, suffix] = site.split('://*.') as [string, string];
    if (protocol !== `${scheme}:` || !host.endsWith(`.${suffix}`)) return false;
    // One name in front, not something deeper under it.
    const name = host.slice(0, -(suffix.length + 1));
    return name.length > 0 && !name.includes('.');
  });
}

const site = z.string().transform((value, context) => {
  const normal = normalizeSite(value);
  if (!normal) context.addIssue({ code: 'custom', message: `"${value}" is not a site address, such as https://app.example.com` });
  return normal ?? value;
});

/** A cash drawer plugged into the receipt printer, which opens it. `pin`: the connector it is wired to, 2 on most. */
export const drawerConfig = z.object({ pin: z.union([z.literal(2), z.literal(5)]).default(2) });
export type DrawerConfig = z.output<typeof drawerConfig>;

const host = z.string().trim().min(1);
const rawPort = z.number().int().min(1).max(65535).default(9100);

export const printerConfig = z.discriminatedUnion('kind', [
  /**
   * A printer this computer knows, printed on through its driver: page printers and receipt
   * printers with a driver. No name: the default printer. `escpos`: it is a receipt printer that
   * takes ESC/POS commands, which apps may then send it (one with a cash drawer takes them anyway).
   * Through CUPS, jobs laid out as lines then print on it as ESC/POS too, `columns` across.
   */
  z.object({
    kind: localKind,
    name: z.string().trim().min(1).optional(),
    escpos: z.boolean().optional(),
    columns: z.number().int().min(24).max(80).optional(),
    drawer: drawerConfig.optional(),
  }),
  /** A receipt printer on the network that takes ESC/POS on a raw port. */
  z.object({
    kind: z.literal('network'),
    host,
    port: rawPort,
    columns: z.number().int().min(24).max(80).default(DEFAULT_COLUMNS),
    cut: z.boolean().default(true),
    drawer: drawerConfig.optional(),
  }),
  /** No printer: each job saved as a text file, to try the agent out or keep copies. */
  z.object({ kind: z.literal('folder'), path: z.string().trim().min(1), columns: z.number().int().min(24).max(120).default(DEFAULT_COLUMNS), drawer: drawerConfig.optional() }),
]);
export type PrinterConfig = z.output<typeof printerConfig>;

/** Whether the printer for receipts takes ESC/POS commands. A folder keeps them as files. */
export const takesEscpos = (config: PrinterConfig): boolean => (config.kind === 'windows' || config.kind === 'cups' ? Boolean(config.escpos || config.drawer) : true);

/**
 * A label printer, which prints the commands apps send it in its language (Zebra's ZPL, TSC's
 * TSPL): one this computer knows, by its name; one on the network, on its raw port; or a folder.
 */
export const labelPrinterConfig = z.discriminatedUnion('kind', [
  z.object({ kind: localKind, name: z.string().trim().min(1), language: z.enum(LABEL_LANGUAGES).default('zpl') }),
  z.object({ kind: z.literal('network'), host, port: rawPort, language: z.enum(LABEL_LANGUAGES).default('zpl') }),
  z.object({ kind: z.literal('folder'), path: z.string().trim().min(1), language: z.enum(LABEL_LANGUAGES).default('zpl') }),
]);
export type LabelPrinterConfig = z.output<typeof labelPrinterConfig>;

/** Where documents (PDFs, pictures, web pages) print: a printer this computer knows, or a folder. */
export const pagePrinterConfig = z.discriminatedUnion('kind', [
  z.object({ kind: localKind, name: z.string().trim().min(1).optional() }),
  z.object({ kind: z.literal('folder'), path: z.string().trim().min(1) }),
]);
export type PagePrinterConfig = z.output<typeof pagePrinterConfig>;

export const agentConfig = z.object({
  port: z.number().int().min(1024).max(65535).default(DEFAULT_PORT),
  sites: z.array(site).default([]),
  /** Where jobs laid out as lines print: receipts, slips. */
  printer: printerConfig.default({ kind: LOCAL_KIND }),
  /** Where documents print. Left out: the same printer, unless that is a receipt printer on the network. */
  pages: pagePrinterConfig.optional(),
  /** Where label printers' commands print. Left out: none is set up. */
  labels: labelPrinterConfig.optional(),
});
export type AgentConfig = z.output<typeof agentConfig>;
export type AgentConfigInput = z.input<typeof agentConfig>;

/** Where documents print, as set up or as it follows from the printer for lines. */
export function pagePrinterOf(config: Pick<AgentConfig, 'printer' | 'pages'>): PagePrinterConfig {
  if (config.pages) return config.pages;
  if (config.printer.kind === 'folder') return { kind: 'folder', path: config.printer.path };
  if ((config.printer.kind === 'windows' || config.printer.kind === 'cups') && config.printer.name) return { kind: LOCAL_KIND, name: config.printer.name };
  return { kind: LOCAL_KIND };
}

/** Where the setup is kept unless `--config` or `KOSHI_WEBPRINT_CONFIG` says otherwise. */
export function defaultConfigPath(env: Record<string, string | undefined> = process.env, platform: Platform = PLATFORM): string {
  return join(appFolder('Koshi webPrint', 'koshi-webprint', env, platform), 'koshi-webprint.json');
}

/**
 * The user's own folder for the app: in their local app data on Windows, in Application Support
 * on macOS, among their settings (`~/.config`) on Linux.
 */
export function appFolder(app: string, slug: string, env: Record<string, string | undefined> = process.env, platform: Platform = PLATFORM): string {
  const home = env.HOME || homedir();
  if (platform === 'windows') return env.LOCALAPPDATA ? join(env.LOCALAPPDATA, app) : join(home, `.${slug}`);
  if (platform === 'macos') return join(home, 'Library', 'Application Support', app);
  return join(env.XDG_CONFIG_HOME || join(home, '.config'), slug);
}

/** Where the setup was kept before 0.6.0, when the app was called Print Companion (on Windows alone). */
export function oldConfigPath(): string {
  return join(appFolder('Print Companion', 'print-companion'), 'print-companion.json');
}

export class ConfigError extends Error {}

/** The setup in a file; the defaults when there is no file yet. */
export function readConfig(path: string): AgentConfig {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return agentConfig.parse({});
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new ConfigError(`${path} is not valid JSON. Fix it, or run setup again.`);
  }
  const parsed = agentConfig.safeParse(raw);
  if (!parsed.success) throw new ConfigError(`${path}: ${parsed.error.issues.map((issue) => `${issue.path.join('.') || 'setup'}: ${issue.message}`).join('; ')}`);
  return parsed.data;
}

export function writeConfig(path: string, config: AgentConfigInput): AgentConfig {
  const parsed = agentConfig.parse(config);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(parsed, null, 2)}\n`);
  return parsed;
}
