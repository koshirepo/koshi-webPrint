/**
 * Print Companion: runs on a computer so the web apps allowed on it print at once on its printer,
 * with no print dialog. The packaged program is its own installer: opened, it installs itself for
 * the Windows user, or opens its settings once installed. See README.md.
 */
import { appendFileSync, existsSync, readFileSync, renameSync, statSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { documentJob, printJob, testPrintJob, type DocumentJob } from './protocol';
import manifest from '../package.json' with { type: 'json' };
import { ConfigError, defaultConfigPath, normalizeSite, pagePrinterOf, readConfig, writeConfig, type AgentConfig, type AgentConfigInput, type PagePrinterConfig, type PrinterConfig } from './config';
import { testPageHtml } from './documents';
import { ensureRunning, install, InstallError, installPlaces, message, openInBrowser, samePath, settingsUrl, uninstall } from './install';
import { PrintError, pagePrinterFor, printerFor, windowsPrinters } from './printers';
import { createHandler, MAX_BODY_BYTES } from './server';
import { fileState } from './state';

const VERSION: string = manifest.version;
/** Packaged as an .exe, rather than run from the source with Bun. */
const packaged = !/^bun(\.exe)?$/i.test(basename(process.execPath));
const self = packaged ? basename(process.execPath) : 'bun src/main.ts';

const HELP = `Print Companion ${VERSION}: prints from web apps on this computer, with no print dialog.

Opened with no command, the packaged program installs itself for this Windows user, or opens its
settings page once installed. Commands, for support and for installing on many computers:

  ${self} run             Run Print Companion (Windows does this at sign-in)
  ${self} settings        Open the settings page
  ${self} install [setup options] [--quiet]
                          Install for this Windows user, without asking, and start it
  ${self} uninstall [--quiet]
                          Stop it and remove it
  ${self} setup [options] Change the setup:
      --site <address>          A web app's site, such as https://app.example.com (repeat for more)
      --printer "<name>"        A printer on this computer, by its name in "printers"
      --default-printer         This computer's default printer
      --network <host[:port]>   A receipt printer on the network (ESC/POS, port 9100 unless given)
      --columns <n>             Characters across a network receipt printer: 48 for 80 mm, 32 for 58 mm
      --no-cut                  The network receipt printer has no cutter
      --folder <path>           No printer: save each job as a text file
      --page-printer "<name>"   Print documents (PDFs, pictures, web pages) on another printer
      --page-default-printer    Print documents on this computer's default printer
      --page-folder <path>      Save documents in a folder, as PDFs and pictures
      --page-same               Print documents on the printer above (unless it is on the network)
      --port <n>                Listen on another port than 17777
  ${self} printers        List the printers on this computer
  ${self} test [pages]    Print a test page: for receipts, or for documents
  ${self} print <file> [--printer "<name>"]
                          Print a PDF, a PNG or JPEG picture, or a web page (.html) as a document

  --config <file>  Use another setup file than ${defaultConfigPath()}

The packaged program has no console window: to read what a command prints, send it on, as in
  ${self} printers | Out-Host
`;

type Values = Record<string, string | boolean | string[] | undefined>;

function fail(text: string): never {
  console.error(text);
  process.exit(1);
}

/** Notes to the console and to print-companion.log beside the setup, which is started afresh past 1 MB. */
function logger(file: string): (text: string) => void {
  try {
    if (existsSync(file) && statSync(file).size > 1024 * 1024) renameSync(file, `${file}.old`);
  } catch {
    // An old log in the way is no reason not to print.
  }
  return (text) => {
    const line = `${new Date().toISOString()} ${text}`;
    console.log(line);
    try {
      appendFileSync(file, `${line}\n`);
    } catch {
      // Nowhere to keep it; the console has it.
    }
  };
}

function describe(config: AgentConfig): string {
  const sites = config.sites.length > 0 ? config.sites.join(', ') : 'no site yet';
  const receipts = printerFor(config.printer).name;
  const pages = pagePrinterFor(pagePrinterOf(config)).name;
  const where = pages === receipts ? `on ${receipts}` : `receipts on ${receipts} and documents on ${pages}`;
  return `Prints ${where} for ${sites}, at ${settingsUrl(config.port).replace('/settings', '')}`;
}

function run(configPath: string): void {
  const config = readConfig(configPath);
  const log = logger(join(dirname(configPath), 'print-companion.log'));
  const fetch = createHandler({ state: fileState(configPath, config), version: VERSION, log, listPrinters: windowsPrinters });
  try {
    Bun.serve({ hostname: '127.0.0.1', port: config.port, maxRequestBodySize: MAX_BODY_BYTES + 1024 * 1024, fetch });
  } catch (error) {
    log(`Could not listen on port ${config.port}: Print Companion is probably running already. (${error instanceof Error ? error.message : String(error)})`);
    process.exit(1);
  }
  log(`Print Companion ${VERSION} started. ${describe(config)}.`);
}

/** The printer the command line asks for, or the one set up already. */
function printerFromOptions(values: Values, current: PrinterConfig): PrinterConfig {
  const chosen = ['printer', 'default-printer', 'network', 'folder'].filter((name) => values[name] !== undefined && values[name] !== false);
  if (chosen.length > 1) fail('Choose one of --printer, --default-printer, --network and --folder.');
  const columns = values.columns === undefined ? undefined : Number(values.columns);
  if (columns !== undefined && !Number.isInteger(columns)) fail('--columns takes a number, such as 48 or 32.');
  if (values.printer) return { kind: 'windows', name: String(values.printer) };
  if (values['default-printer']) return { kind: 'windows' };
  if (values.network) {
    const [host = '', port] = String(values.network).split(':');
    return { kind: 'network', host, port: port ? Number(port) : 9100, columns: columns ?? 48, cut: !values['no-cut'] };
  }
  if (values.folder) return { kind: 'folder', path: String(values.folder), columns: columns ?? 48 };
  // Only the cutter or the width changes on the printer already set up.
  if (current.kind === 'network') return { ...current, columns: columns ?? current.columns, cut: values['no-cut'] ? false : current.cut };
  if (current.kind === 'folder' && columns) return { ...current, columns };
  return current;
}

/** Where documents print, as the command line asks, or as set up already. Undefined: the printer for lines. */
function pagesFromOptions(values: Values, current: PagePrinterConfig | undefined): PagePrinterConfig | undefined {
  const chosen = ['page-printer', 'page-default-printer', 'page-folder', 'page-same'].filter((name) => values[name] !== undefined && values[name] !== false);
  if (chosen.length > 1) fail('Choose one of --page-printer, --page-default-printer, --page-folder and --page-same.');
  if (values['page-printer']) return { kind: 'windows', name: String(values['page-printer']) };
  if (values['page-default-printer']) return { kind: 'windows' };
  if (values['page-folder']) return { kind: 'folder', path: String(values['page-folder']) };
  if (values['page-same']) return undefined;
  return current;
}

/** The setup the command line asks for, on top of the one saved. */
function setupFromOptions(configPath: string, values: Values): AgentConfigInput {
  const current = readConfig(configPath);
  const given = (values.site as string[] | undefined) ?? [];
  const sites = given.map((site) => normalizeSite(site) ?? fail(`"${site}" is not a site address. Give it like https://greenwood.example.com`));
  return {
    port: values.port === undefined ? current.port : Number(values.port),
    sites: given.length > 0 ? [...new Set([...current.sites, ...sites])] : current.sites,
    printer: printerFromOptions(values, current.printer),
    pages: pagesFromOptions(values, current.pages),
  };
}

const SETUP_FLAGS = ['site', 'printer', 'default-printer', 'network', 'columns', 'no-cut', 'folder', 'page-printer', 'page-default-printer', 'page-folder', 'page-same', 'port'];
const hasSetupFlags = (values: Values) => SETUP_FLAGS.some((flag) => values[flag] !== undefined);

function setup(configPath: string, values: Values): void {
  let saved: AgentConfig;
  try {
    saved = writeConfig(configPath, setupFromOptions(configPath, values));
  } catch (error) {
    fail(`That setup cannot be used: ${error instanceof Error ? error.message : String(error)}`);
  }
  console.log(`Saved ${configPath}\n${describe(saved)}.\nIf Print Companion is running, start it again to use this setup.`);
}

async function listPrinters(): Promise<void> {
  const printers = await windowsPrinters();
  if (printers.length === 0) return console.log('This computer has no printers.');
  for (const printer of printers) console.log(`${printer.isDefault ? '* ' : '  '}${printer.name}`);
  console.log('\n* the default printer. Choose one with: setup --printer "<name>"');
}

async function testPage(configPath: string, what: string | undefined): Promise<void> {
  const config = readConfig(configPath);
  if (what === 'pages') {
    const printer = pagePrinterFor(pagePrinterOf(config));
    console.log(`Printing a test page for documents on ${printer.name}…`);
    await printer.printDocument(documentJob.parse({ title: 'Test page', document: { type: 'html', html: testPageHtml(printer.name, new Date().toLocaleString()) } }), null);
  } else {
    if (what !== undefined) fail(`"test" prints a test page for receipts, or with "pages", for documents: not "${what}".`);
    const printer = printerFor(config.printer);
    console.log(`Printing a test page on ${printer.name}…`);
    await printer.print(printJob.parse(testPrintJob(new Date().toLocaleString())));
  }
  console.log('Sent. If nothing came out, check the printer, and the name in "printers".');
}

/** Prints a file as a document, on the printer for documents or the one named. */
async function printFile(configPath: string, file: string | undefined, printerName: string | undefined): Promise<void> {
  if (!file) fail('Say which file to print: print <file>');
  const type = ({ '.pdf': 'pdf', '.png': 'image', '.jpg': 'image', '.jpeg': 'image', '.html': 'html', '.htm': 'html' } as const)[extname(file).toLowerCase()];
  if (!type) fail('Print Companion prints PDFs, PNG and JPEG pictures, and web pages (.html).');
  let bytes: Buffer;
  try {
    bytes = readFileSync(file);
  } catch {
    fail(`${file} could not be read.`);
  }
  const document: DocumentJob['document'] = type === 'html' ? { type, html: bytes.toString('utf8') } : { type, data: bytes.toString('base64') };
  const parsed = documentJob.safeParse({ title: basename(file).slice(0, 100), document, printer: printerName });
  if (!parsed.success) fail(`${file} cannot be printed: ${parsed.error.issues[0]?.message ?? 'it is not what its name says'}.`);
  const printer = printerName ? printerFor({ kind: 'windows', name: printerName }) : pagePrinterFor(pagePrinterOf(readConfig(configPath)));
  console.log(`Printing ${basename(file)} on ${printer.name}…`);
  await printer.printDocument(parsed.data, null);
  console.log('Sent.');
}

/** Opened with no command: install, or update, or open the settings once installed. */
async function open(configPath: string, customConfig: boolean): Promise<void> {
  const places = installPlaces();
  const { port } = readConfig(configPath);
  if (samePath(process.execPath, places.exe)) {
    await ensureRunning(places, configPath, customConfig);
    return openInBrowser(settingsUrl(port));
  }
  const question = existsSync(places.exe)
    ? `Update Print Companion on this computer to version ${VERSION}?`
    : `Install Print Companion for ${process.env.USERNAME ?? 'you'}?\n\nIt lets the web apps you allow print on this computer's printers at once, with no print dialog: a receipt the moment a payment is taken, or a certificate. It starts when you sign in to Windows, and can be removed from Settings > Apps.`;
  if (!(await message(question, 'question'))) return;
  await install({ places, configPath, customConfig, version: VERSION });
  await openInBrowser(settingsUrl(port, '?welcome'));
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    args: Bun.argv.slice(2),
    allowPositionals: true,
    options: {
      config: { type: 'string' },
      site: { type: 'string', multiple: true },
      printer: { type: 'string' },
      'default-printer': { type: 'boolean' },
      network: { type: 'string' },
      columns: { type: 'string' },
      'no-cut': { type: 'boolean' },
      folder: { type: 'string' },
      'page-printer': { type: 'string' },
      'page-default-printer': { type: 'boolean' },
      'page-folder': { type: 'string' },
      'page-same': { type: 'boolean' },
      port: { type: 'string' },
      quiet: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  const configPath = values.config ?? process.env.PRINT_COMPANION_CONFIG ?? defaultConfigPath();
  const customConfig = !samePath(configPath, defaultConfigPath());
  const command = values.help ? 'help' : (positionals[0] ?? (packaged ? 'open' : 'run'));
  switch (command) {
    case 'open':
      // Nobody reads a console here: what goes wrong is said in a window.
      return open(configPath, customConfig).catch(async (error: unknown) => {
        await message(error instanceof Error ? error.message : String(error), 'error');
        process.exit(1);
      });
    case 'run':
      return run(configPath);
    case 'settings':
      await ensureRunning(installPlaces(), configPath, customConfig);
      return openInBrowser(settingsUrl(readConfig(configPath).port));
    case 'install': {
      await install({ places: installPlaces(), configPath, customConfig, version: VERSION, setup: hasSetupFlags(values) ? setupFromOptions(configPath, values) : undefined });
      return console.log(`Installed for ${process.env.USERNAME ?? 'this user'}, and running. ${describe(readConfig(configPath))}.`);
    }
    case 'uninstall':
      await uninstall(installPlaces(), configPath, !customConfig);
      if (!values.quiet) await message('Print Companion was removed from this computer.');
      return;
    case 'setup':
      return setup(configPath, values);
    case 'printers':
      return listPrinters();
    case 'test':
      return testPage(configPath, positionals[1]);
    case 'print':
      return printFile(configPath, positionals[1], values.printer);
    case 'help':
      return void console.log(HELP);
    default:
      fail(`There is no "${command}" command.\n\n${HELP}`);
  }
}

main().catch((error: unknown) => {
  if (error instanceof ConfigError || error instanceof PrintError || error instanceof InstallError) fail(error.message);
  if (error instanceof TypeError && 'code' in error && String(error.code).startsWith('ERR_PARSE_ARGS')) fail(`${error.message}\n\n${HELP}`);
  fail(error instanceof Error ? (error.stack ?? error.message) : String(error));
});
