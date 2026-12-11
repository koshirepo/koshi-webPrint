/**
 * Koshi webPrint: runs on a computer so the web apps allowed on it print at once on its printer,
 * with no print dialog. The packaged program is its own installer: opened, it installs itself for
 * the person signed in, or opens its settings once installed. On Windows, macOS and Linux. See README.md.
 */
import { appendFileSync, existsSync, readFileSync, renameSync, statSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { LABEL_LANGUAGES, LANGUAGE_NAMES, RAW_LANGUAGES, documentJob, printJob, rawDestination, rawJob, testPrintJob, type DocumentJob, type LabelLanguage, type RawLanguage } from './protocol';
import manifest from '../package.json' with { type: 'json' };
import { ConfigError, defaultConfigPath, normalizeSite, pagePrinterOf, readConfig, writeConfig, type AgentConfig, type AgentConfigInput, type LabelPrinterConfig, type PagePrinterConfig, type PrinterConfig } from './config';
import { testPageHtml } from './documents';
import { ensureRunning, formerInstall, install, InstallError, installPlaces, message, openInBrowser, removalHint, samePath, settingsUrl, uninstall } from './install';
import { PrintError, labelPrinterFor, pagePrinterFor, printerFor, systemPrinters, type Printer } from './printers';
import { testLabelJob } from './raw';
import { LOCAL_KIND, OS_NAME, PLATFORM } from './platform';
import { createHandler, MAX_BODY_BYTES } from './server';
import { fileState } from './state';
import { sweepTempFolders } from './temp';

const VERSION: string = manifest.version;
/** Packaged as an .exe, rather than run from the source with Bun. */
const packaged = !/^bun(\.exe)?$/i.test(basename(process.execPath));
const self = packaged ? basename(process.execPath) : 'bun src/main.ts';

const HELP = `Koshi webPrint ${VERSION}: prints from web apps on this computer, with no print dialog.

Opened with no command, the packaged program installs itself for this ${OS_NAME} user, or opens its
settings page once installed. Commands, for support and for installing on many computers:

  ${self} run             Run Koshi webPrint (done at every sign-in once installed)
  ${self} settings        Open the settings page
  ${self} install [setup options] [--quiet]
                          Install for this ${OS_NAME} user, without asking, and start it
  ${self} uninstall [--quiet]
                          Stop it and remove it
  ${self} setup [options] Change the setup:
      --site <address>          A web app's site, such as https://app.example.com (repeat for more)
      --printer "<name>"        A printer on this computer, by its name in "printers"
      --default-printer         This computer's default printer
      --network <host[:port]>   A receipt printer on the network (ESC/POS, port 9100 unless given)
      --columns <n>             Characters across a receipt printer on the network, or one taking ESC/POS
                                through CUPS: 48 for 80 mm, 32 for 58 mm
      --no-cut                  The network receipt printer has no cutter
      --folder <path>           No printer: save each job as a text file
      --escpos                  The receipt printer on this computer takes ESC/POS commands (--no-escpos: not)
      --drawer <2|5>            A cash drawer is plugged into the receipt printer, wired to pin 2 (most) or 5
      --no-drawer               No cash drawer
      --page-printer "<name>"   Print documents (PDFs, pictures, web pages) on another printer
      --page-default-printer    Print documents on this computer's default printer
      --page-folder <path>      Save documents in a folder, as PDFs and pictures
      --page-same               Print documents on the printer above (unless it is on the network)
      --label-printer "<name>"  Print labels on a label printer on this computer
      --label-network <host[:port]>
                                Print labels on a label printer on the network (port 9100 unless given)
      --label-folder <path>     Save labels in a folder, as files of commands
      --label-language <name>   The label printer's language: ${LABEL_LANGUAGES.join(', ')} (zpl unless given)
      --no-labels               No printer for labels
      --port <n>                Listen on another port than 17777
  ${self} printers        List the printers on this computer
  ${self} status [receipts|pages|labels]
                          Say whether a printer can print now: paper, cover, offline
  ${self} test [pages|labels]
                          Print a test page: for receipts, for documents, or a test label
  ${self} drawer          Open the cash drawer
  ${self} print <file> [--printer "<name>"] [--raw <language>]
                          Print a PDF, a PNG or JPEG picture, or a web page (.html) as a document;
                          or a file of printer commands (.zpl, .epl, .tspl, .cpcl, or any file with
                          --raw ${RAW_LANGUAGES.join('|')})

  --config <file>  Use another setup file than ${defaultConfigPath()}
${
  PLATFORM === 'windows'
    ? `
The packaged program has no console window: to read what a command prints, send it on, as in
  ${self} printers | Out-Host
`
    : ''
}`;

type Values = Record<string, string | boolean | string[] | undefined>;

function fail(text: string): never {
  console.error(text);
  process.exit(1);
}

/** Notes to the console and to koshi-webprint.log beside the setup, which is started afresh past 1 MB. */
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
  const labels = config.labels ? ` and labels on ${labelPrinterFor(config.labels).name} (${config.labels.language})` : '';
  const where = pages === receipts ? `on ${receipts}` : `receipts on ${receipts}, documents on ${pages}`;
  const drawer = config.printer.drawer ? `, with a cash drawer on pin ${config.printer.drawer.pin}` : '';
  return `Prints ${where}${drawer}${labels} for ${sites}, at ${settingsUrl(config.port).replace('/settings', '')}`;
}

function run(configPath: string): void {
  const config = readConfig(configPath);
  const log = logger(join(dirname(configPath), 'koshi-webprint.log'));
  const handle = createHandler({ state: fileState(configPath, config), version: VERSION, log, listPrinters: systemPrinters });
  try {
    Bun.serve({
      hostname: '127.0.0.1',
      port: config.port,
      // Past the limit for a job, so one too large is answered in words the site can read; far past it, the server refuses it by itself.
      maxRequestBodySize: MAX_BODY_BYTES * 4,
      fetch: (request, server) => {
        // A job is answered when it has printed, which can take minutes (a long PDF, a job waiting
        // its turn), not cut off after the server's ten seconds. Every step has a time limit of its own.
        server.timeout(request, 0);
        return handle(request);
      },
    });
  } catch (error) {
    log(`Could not listen on port ${config.port}: Koshi webPrint is probably running already. (${error instanceof Error ? error.message : String(error)})`);
    process.exit(1);
  }
  // What earlier runs left in the temporary folder, and no run still going uses.
  sweepTempFolders();
  log(`Koshi webPrint ${VERSION} started. ${describe(config)}.`);
}

const isGiven = (values: Values, name: string) => values[name] !== undefined && values[name] !== false;

/** The printer the command line asks for, or the one set up already. */
function printerFromOptions(values: Values, current: PrinterConfig): PrinterConfig {
  const chosen = ['printer', 'default-printer', 'network', 'folder'].filter((name) => isGiven(values, name));
  if (chosen.length > 1) fail('Choose one of --printer, --default-printer, --network and --folder.');
  if (isGiven(values, 'drawer') && isGiven(values, 'no-drawer')) fail('Choose one of --drawer and --no-drawer.');
  if (isGiven(values, 'escpos') && isGiven(values, 'no-escpos')) fail('Choose one of --escpos and --no-escpos.');
  const columns = values.columns === undefined ? undefined : Number(values.columns);
  if (columns !== undefined && !Number.isInteger(columns)) fail('--columns takes a number, such as 48 or 32.');
  const pin = values.drawer === undefined ? undefined : Number(values.drawer);
  if (pin !== undefined && pin !== 2 && pin !== 5) fail('--drawer takes the pin the drawer is wired to: 2 (most drawers) or 5.');
  // The drawer stays with the printer unless the command line says otherwise.
  const drawer = pin !== undefined ? { pin: pin as 2 | 5 } : values['no-drawer'] ? undefined : current.drawer;
  const withDrawer = <T extends object>(printer: T) => (drawer ? { ...printer, drawer } : printer);
  const local = current.kind === 'windows' || current.kind === 'cups' ? current : undefined;
  const escpos = values.escpos ? true : values['no-escpos'] ? false : local?.escpos;
  const localColumns = columns ?? local?.columns;
  const onThisComputer = (name?: string): PrinterConfig =>
    withDrawer({ kind: LOCAL_KIND, ...(name ? { name } : {}), ...(escpos ? { escpos } : {}), ...(localColumns ? { columns: localColumns } : {}) });
  if (values.printer) return onThisComputer(String(values.printer));
  if (values['default-printer']) return onThisComputer();
  if (values.network) {
    const [host = '', port] = String(values.network).split(':');
    return withDrawer({ kind: 'network' as const, host, port: port ? Number(port) : 9100, columns: columns ?? 48, cut: !values['no-cut'] });
  }
  if (values.folder) return withDrawer({ kind: 'folder' as const, path: String(values.folder), columns: columns ?? 48 });
  // Only the cutter, the width, ESC/POS or the drawer changes on the printer already set up.
  const { drawer: _, ...rest } = current;
  if (rest.kind === 'network') return withDrawer({ ...rest, columns: columns ?? rest.columns, cut: values['no-cut'] ? false : rest.cut });
  if (rest.kind === 'folder') return withDrawer({ ...rest, columns: columns ?? rest.columns });
  return onThisComputer(rest.name);
}

/** Where labels print, as the command line asks, or as set up already. Undefined: none. */
function labelsFromOptions(values: Values, current: LabelPrinterConfig | undefined): LabelPrinterConfig | undefined {
  const chosen = ['label-printer', 'label-network', 'label-folder', 'no-labels'].filter((name) => isGiven(values, name));
  if (chosen.length > 1) fail('Choose one of --label-printer, --label-network, --label-folder and --no-labels.');
  const given = values['label-language'] === undefined ? undefined : String(values['label-language']).toLowerCase();
  if (given !== undefined && !(LABEL_LANGUAGES as readonly string[]).includes(given)) fail(`--label-language takes one of ${LABEL_LANGUAGES.join(', ')}.`);
  const language = (given ?? current?.language ?? 'zpl') as LabelLanguage;
  if (values['label-printer']) return { kind: LOCAL_KIND, name: String(values['label-printer']), language };
  if (values['label-network']) {
    const [host = '', port] = String(values['label-network']).split(':');
    return { kind: 'network', host, port: port ? Number(port) : 9100, language };
  }
  if (values['label-folder']) return { kind: 'folder', path: String(values['label-folder']), language };
  if (values['no-labels']) return undefined;
  if (given && !current) fail('--label-language goes with a label printer: --label-printer, --label-network or --label-folder.');
  return current ? { ...current, language } : undefined;
}

/** Where documents print, as the command line asks, or as set up already. Undefined: the printer for lines. */
function pagesFromOptions(values: Values, current: PagePrinterConfig | undefined): PagePrinterConfig | undefined {
  const chosen = ['page-printer', 'page-default-printer', 'page-folder', 'page-same'].filter((name) => values[name] !== undefined && values[name] !== false);
  if (chosen.length > 1) fail('Choose one of --page-printer, --page-default-printer, --page-folder and --page-same.');
  if (values['page-printer']) return { kind: LOCAL_KIND, name: String(values['page-printer']) };
  if (values['page-default-printer']) return { kind: LOCAL_KIND };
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
    labels: labelsFromOptions(values, current.labels),
  };
}

const SETUP_FLAGS = [
  'site',
  'printer',
  'default-printer',
  'network',
  'columns',
  'no-cut',
  'folder',
  'escpos',
  'no-escpos',
  'drawer',
  'no-drawer',
  'page-printer',
  'page-default-printer',
  'page-folder',
  'page-same',
  'label-printer',
  'label-network',
  'label-folder',
  'label-language',
  'no-labels',
  'port',
];
const hasSetupFlags = (values: Values) => SETUP_FLAGS.some((flag) => values[flag] !== undefined);

function setup(configPath: string, values: Values): void {
  let saved: AgentConfig;
  try {
    saved = writeConfig(configPath, setupFromOptions(configPath, values));
  } catch (error) {
    fail(`That setup cannot be used: ${error instanceof Error ? error.message : String(error)}`);
  }
  console.log(`Saved ${configPath}\n${describe(saved)}.\nIf Koshi webPrint is running, start it again to use this setup.`);
}

async function listPrinters(): Promise<void> {
  const printers = await systemPrinters();
  if (printers.length === 0) return console.log('This computer has no printers.');
  for (const printer of printers) console.log(`${printer.isDefault ? '* ' : '  '}${printer.name}`);
  console.log('\n* the default printer. Choose one with: setup --printer "<name>"');
}

/** The printer for labels, or a message to set one up. */
function labelPrinterOf(config: AgentConfig): Printer {
  if (!config.labels) fail('No printer for labels is set up. Set one up with: setup --label-printer "<name>" (or --label-network <address>)');
  return labelPrinterFor(config.labels);
}

async function testPage(configPath: string, what: string | undefined): Promise<void> {
  const config = readConfig(configPath);
  const printedAt = new Date().toLocaleString();
  if (what === 'pages') {
    const printer = pagePrinterFor(pagePrinterOf(config));
    console.log(`Printing a test page for documents on ${printer.name}…`);
    await printer.printDocument(documentJob.parse({ title: 'Test page', document: { type: 'html', html: testPageHtml(printer.name, printedAt) } }), null);
  } else if (what === 'labels') {
    const printer = labelPrinterOf(config);
    const job = testLabelJob(config.labels!.language, printedAt);
    if (!job) fail(`There is no test label in ${LANGUAGE_NAMES[config.labels!.language]}. Print one with: print <file> --raw ${config.labels!.language}`);
    console.log(`Printing a test label in ${config.labels!.language} on ${printer.name}…`);
    await printer.printRaw(job);
  } else {
    if (what !== undefined) fail(`"test" prints a test page for receipts, or with "pages", for documents, or with "labels", a test label: not "${what}".`);
    const printer = printerFor(config.printer);
    console.log(`Printing a test page on ${printer.name}…`);
    await printer.print(printJob.parse(testPrintJob(printedAt)));
  }
  console.log('Sent. If nothing came out, check the printer, and the name in "printers".');
}

const RAW_EXTENSIONS: Record<string, RawLanguage> = { '.zpl': 'zpl', '.epl': 'epl', '.tspl': 'tspl', '.cpcl': 'cpcl', '.dpl': 'dpl', '.sbpl': 'sbpl' };

/** Prints a file of printer commands where an app's would print, or on the printer named. */
async function printRawFile(config: AgentConfig, file: string, bytes: Buffer, language: RawLanguage, printerName: string | undefined): Promise<void> {
  const parsed = rawJob.safeParse({ title: basename(file).slice(0, 100), raw: { language, data: bytes.toString('base64') }, printer: printerName });
  if (!parsed.success) fail(`${file} cannot be printed: ${parsed.error.issues[0]?.message ?? 'it is empty'}.`);
  const where = rawDestination(language);
  let printer: Printer;
  if (printerName) printer = printerFor({ kind: LOCAL_KIND, name: printerName });
  else if (where === 'labels') printer = labelPrinterOf(config);
  else {
    printer = printerFor(config.printer);
    if (!printer.escpos) fail('The printer for receipts is not set up as one that takes ESC/POS commands: setup --escpos, or name a printer with --printer.');
  }
  console.log(`Sending ${basename(file)} (${LANGUAGE_NAMES[language]}) to ${printer.name}…`);
  await printer.printRaw(parsed.data);
  console.log('Sent.');
}

/** Prints a file as a document, on the printer for documents or the one named; or a file of printer commands. */
async function printFile(configPath: string, file: string | undefined, printerName: string | undefined, rawLanguage: string | undefined): Promise<void> {
  if (!file) fail('Say which file to print: print <file>');
  if (rawLanguage !== undefined && !(RAW_LANGUAGES as readonly string[]).includes(rawLanguage)) fail(`--raw takes one of ${RAW_LANGUAGES.join(', ')}.`);
  const language = (rawLanguage as RawLanguage | undefined) ?? RAW_EXTENSIONS[extname(file).toLowerCase()];
  const type = ({ '.pdf': 'pdf', '.png': 'image', '.jpg': 'image', '.jpeg': 'image', '.html': 'html', '.htm': 'html' } as const)[extname(file).toLowerCase()];
  if (!type && !language) fail('Koshi webPrint prints PDFs, PNG and JPEG pictures, web pages (.html), and files of label printer commands (.zpl, .epl, .tspl, .cpcl). For other commands, say their language with --raw.');
  let bytes: Buffer;
  try {
    bytes = readFileSync(file);
  } catch {
    fail(`${file} could not be read.`);
  }
  if (language) return printRawFile(readConfig(configPath), file, bytes, language, printerName);
  if (!type) return;
  const document: DocumentJob['document'] = type === 'html' ? { type, html: bytes.toString('utf8') } : { type, data: bytes.toString('base64') };
  const parsed = documentJob.safeParse({ title: basename(file).slice(0, 100), document, printer: printerName });
  if (!parsed.success) fail(`${file} cannot be printed: ${parsed.error.issues[0]?.message ?? 'it is not what its name says'}.`);
  const printer = printerName ? printerFor({ kind: LOCAL_KIND, name: printerName }) : pagePrinterFor(pagePrinterOf(readConfig(configPath)));
  console.log(`Printing ${basename(file)} on ${printer.name}…`);
  await printer.printDocument(parsed.data, null);
  console.log('Sent.');
}

/** Says how a printer set up is, or the one named. */
async function printerStatus(configPath: string, what: string | undefined, printerName: string | undefined): Promise<void> {
  const config = readConfig(configPath);
  let printer: Printer;
  if (printerName) printer = printerFor({ kind: LOCAL_KIND, name: printerName });
  else if (what === 'pages') printer = pagePrinterFor(pagePrinterOf(config));
  else if (what === 'labels') printer = labelPrinterOf(config);
  else if (what === undefined || what === 'receipts') printer = printerFor(config.printer);
  else fail(`"status" says how the printer for receipts, pages or labels is: not "${what}".`);
  const condition = await printer.condition();
  console.log(condition.message);
  if (condition.jobs) console.log(`${condition.jobs} job${condition.jobs === 1 ? '' : 's'} waiting in the print queue.`);
  if (condition.ready === false) process.exitCode = 2;
}

async function openDrawer(configPath: string): Promise<void> {
  const printer = printerFor(readConfig(configPath).printer);
  if (!printer.openDrawer) fail('No cash drawer is set up. Set one up with: setup --drawer 2 (or 5, for the drawers wired to pin 5)');
  console.log(`Opening the cash drawer on ${printer.name}…`);
  await printer.openDrawer();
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
    ? `Update Koshi webPrint on this computer to version ${VERSION}?`
    : formerInstall()
      ? `Update Print Companion on this computer to version ${VERSION}?\n\nIt is now called Koshi webPrint. Its printers and the sites allowed to print stay as they are.`
      : `Install Koshi webPrint for ${process.env.USERNAME ?? process.env.USER ?? 'you'}?\n\nIt lets the web apps you allow print on this computer's printers at once, with no print dialog: a receipt the moment a payment is taken, or a certificate. It starts when you sign in to ${OS_NAME}. ${removalHint(places)}`;
  if (!(await message(question, 'question'))) return;
  await install({ places, configPath, customConfig, version: VERSION });
  // Read again: the setup may have come over from Print Companion, with a port of its own.
  await openInBrowser(settingsUrl(readConfig(configPath).port, '?welcome'));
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
      escpos: { type: 'boolean' },
      'no-escpos': { type: 'boolean' },
      drawer: { type: 'string' },
      'no-drawer': { type: 'boolean' },
      'page-printer': { type: 'string' },
      'page-default-printer': { type: 'boolean' },
      'page-folder': { type: 'string' },
      'page-same': { type: 'boolean' },
      'label-printer': { type: 'string' },
      'label-network': { type: 'string' },
      'label-folder': { type: 'string' },
      'label-language': { type: 'string' },
      'no-labels': { type: 'boolean' },
      raw: { type: 'string' },
      port: { type: 'string' },
      quiet: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  const configPath = values.config ?? process.env.KOSHI_WEBPRINT_CONFIG ?? defaultConfigPath();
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
      if (!values.quiet) await message('Koshi webPrint was removed from this computer.');
      return;
    case 'setup':
      return setup(configPath, values);
    case 'printers':
      return listPrinters();
    case 'test':
      return testPage(configPath, positionals[1]);
    case 'status':
      return printerStatus(configPath, positionals[1], values.printer);
    case 'drawer':
      return openDrawer(configPath);
    case 'print':
      return printFile(configPath, positionals[1], values.printer, values.raw);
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
