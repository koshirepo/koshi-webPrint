# Koshi webPrint

A small program for Windows, macOS and Linux that lets a web app print straight away, with no
print dialog. The app hands a document to Koshi webPrint on the same computer, and it prints at
once on the printer chosen there. Any web app can use it, installed or not as a PWA, once the
person at the computer has allowed its site.

It prints:

- **receipts, slips and tickets**, which the app sends as lines (a heading, a label with its
  amount, a rule), laid out for the printer: a receipt roll or a page;
- **PDFs, pictures (PNG, JPEG) and web pages**: certificates, report cards, letters, with the
  paper size, orientation, margins, scaling, colour and two-sided printing the app asks for. A web
  page is laid out by Microsoft Edge, which every Windows computer has (on macOS and Linux, by
  Chrome, Edge, Chromium or Brave, whichever is there), as it would print from the browser;
- **the printer's own commands**, sent as they are: receipts an app lays out itself in ESC/POS,
  labels in ZPL (Zebra), TSPL (TSC and most low-cost label printers), EPL, CPCL, DPL or SBPL, and
  forms for dot-matrix (ESC/P) and laser (PCL) printers.

It also opens the **cash drawer** plugged into the receipt printer, and tells an app **how a
printer is**: out of paper, cover open, offline, jobs waiting.

Receipts, documents and labels each have their own printer, chosen on Koshi webPrint's page, or
named by the app for a job:

- **a printer on the computer**: any page printer (A4, A5), or a receipt or label printer set up
  on the computer (with its driver on Windows; a CUPS queue on macOS and Linux), printing through
  it like any other program. Commands go through the print queue untouched;
- **a receipt or label printer on the network**, on its raw port, 9100, with no driver: an ESC/POS
  receipt printer (Epson, TVS, Xprinter and most others), with the paper cut after each job, or a
  label printer;
- **a folder**: no printer, each job saved as a file (text, PDF, picture, or commands). For trying
  it out.

It runs on:

| | Download | Needs |
| --- | --- | --- |
| Windows | [`koshi-webprint-setup.exe`](https://github.com/koshirepo/koshi-webprint/releases/latest/download/koshi-webprint-setup.exe) | Windows 10 or 11 |
| macOS | [`koshi-webprint-macos.zip`](https://github.com/koshirepo/koshi-webprint/releases/latest/download/koshi-webprint-macos.zip) | macOS 13 Ventura or later, Apple silicon or Intel |
| Linux (Intel, AMD) | [`koshi-webprint-linux-x64.tar.gz`](https://github.com/koshirepo/koshi-webprint/releases/latest/download/koshi-webprint-linux-x64.tar.gz) | CUPS, as Ubuntu, Debian, Fedora, Mint and most desktops have |
| Linux (ARM) | [`koshi-webprint-linux-arm64.tar.gz`](https://github.com/koshirepo/koshi-webprint/releases/latest/download/koshi-webprint-linux-arm64.tar.gz) | CUPS, on a 64-bit system (Raspberry Pi OS 64-bit, among others) |

Not on phones and tablets: iPhone, iPad and Android let no program run in the background for a
browser to reach. On those, a web app prints with the browser's own dialog (AirPrint on an iPhone
or iPad), or straight to a network printer through the printer maker's own web SDK.

## Setting up a computer

1. Download Koshi webPrint for the computer (a web app that uses it usually offers the right one)
   and install it:
   - **Windows**: open `koshi-webprint-setup.exe` and choose **Yes**. It installs for this Windows
     user, with no administrator: in the Start menu, in Settings > Apps (to uninstall it), and
     starting at every sign-in. The program is not signed yet, so Windows may say it protected the
     computer: choose **More info**, then **Run anyway**.
   - **macOS**: open `koshi-webprint-macos.zip`, then open **Koshi webPrint**. The app is not
     signed by Apple yet, so the first time macOS refuses to open it: open **System Settings >
     Privacy & Security**, choose **Open Anyway** beside Koshi webPrint, and open it again. Choose
     **Yes**: it installs for this Mac user, with no administrator, in **Applications** in your
     home folder, starting at every sign-in. The downloaded app can then be thrown away.
   - **Linux**: unpack it and run it, in a terminal:
     ```sh
     tar -xzf koshi-webprint-linux-x64.tar.gz
     ./koshi-webprint/koshi-webprint
     ```
     Choose **Yes**: it installs for this user, with no administrator (in `~/.local/share`), in the
     applications menu, starting at every sign-in. The unpacked folder can then be deleted.
     Without CUPS, install it first (`sudo apt install cups` on Ubuntu and Debian).

   Its settings page opens.
2. On Koshi webPrint's page, choose the printer for receipts and the printer for pages (the same
   one, unless you choose another), and print a test page on each. For a receipt printer on the
   computer, tick **It takes ESC/POS commands** (on macOS and Linux, its queue must be a raw one,
   with no driver, and its paper width chosen beside it); with a cash drawer, tick **A cash drawer
   is plugged into the receipt printer** and try **Open the cash drawer**. With a label printer,
   choose it and its language under **Printer for labels**, and print a test label. Each printer
   shows whether it is ready.
3. In the web app, choose its **Connect** (or open Koshi webPrint's page and add the app's address).
   Koshi webPrint's page asks whether that site may print: choose **Allow**. The browser may ask
   whether the site may use devices on this computer or your network: allow it.

Koshi webPrint's page is always at `http://127.0.0.1:17777` on that computer, and in the Start menu,
Applications or the applications menu as **Koshi webPrint**: the printers, the sites that may
print, and test pages. Its setup is kept in `koshi-webprint.json`, with a log of what was printed
and refused in `koshi-webprint.log` beside it:

- Windows: `%LOCALAPPDATA%\Koshi webPrint\`
- macOS: `~/Library/Application Support/Koshi webPrint/`
- Linux: `~/.config/koshi-webprint/`

On macOS, web apps have been tried in Chrome and Edge. Safari has not been tried yet, and may
refuse to let a secure (`https`) page reach the computer; use Chrome or Edge if it does.

### Installing on many computers

The same program installs without asking, from a command line or a deployment tool, set up at once
(`--help` lists every option):

```powershell
koshi-webprint-setup.exe install --site https://app.example.com --printer "EPSON TM-T82" --escpos --drawer 2 | Out-Host
koshi-webprint-setup.exe install --site https://app.example.com --network 192.168.1.50 --columns 32 --page-printer "HP LaserJet" | Out-Host
koshi-webprint-setup.exe install --site https://app.example.com --label-network 192.168.1.60 --label-language zpl | Out-Host
```

On macOS and Linux, the same with the program in the download
(`"Koshi webPrint.app/Contents/MacOS/koshi-webprint"`, or `./koshi-webprint/koshi-webprint`), and
a printer's name as `lpstat -e` gives it:

```sh
./koshi-webprint/koshi-webprint install --site https://app.example.com --printer TM-T82 --escpos --columns 48 --drawer 2
```

`https://*.example.com` lets every subdomain of a site print, for a computer that several of an
app's tenants share. Uninstall with `uninstall --quiet`, run on the installed program:

- Windows: `"%LOCALAPPDATA%\Programs\Koshi webPrint\koshi-webprint.exe" uninstall --quiet`
- macOS: `"$HOME/Library/Application Support/Koshi webPrint/koshi-webprint" uninstall --quiet`
- Linux: `~/.local/share/koshi-webprint/koshi-webprint uninstall --quiet`

On Windows the program has no console window, so `| Out-Host` is what shows what it says. For
support, `print <file>` prints a PDF, a picture, a web page or a file of label commands (`.zpl`,
`.tspl`…; `--raw escpos` for others) as an app would; `test pages` and `test labels` print the test
page for documents and a test label; `status` (or `status labels`) says whether a printer is ready;
and `drawer` opens the cash drawer.

## Printing from a web app

[`client/koshi-webprint.ts`](client/koshi-webprint.ts) is a ready client: one file, no
dependencies. Copy it into the app.

```ts
import { check, connectUrl, downloadUrl, print } from './koshi-webprint';

const found = await check();
if (found.state === 'not-installed') {
  const download = downloadUrl(); // the one for this computer, or null on a phone or tablet
  if (download) window.open(download);
}
if (found.state === 'not-connected') window.open(connectUrl()); // the person allows this site
if (found.state === 'ready') {
  const { waiting } = await print({
    title: 'Receipt 42',
    lines: [
      { kind: 'text', text: 'Greenwood Store', align: 'center', bold: true, large: true },
      { kind: 'rule' },
      { kind: 'pair', left: 'Notebook x 2', right: '120.00' },
      { kind: 'pair', left: 'Total', right: '120.00', bold: true },
    ],
  });
  // The printer took it but cannot print yet (switched off, out of paper): it waits in the print queue.
  if (waiting) showWarning(waiting.message);
}
```

A receipt is laid out as lines, and Koshi webPrint puts them on paper as its printer needs. A
finished document goes as it is:

```ts
import { printHtml, printPdf, supports } from './koshi-webprint';

if (supports(found.status, 'pdf')) {
  const pdf = await (await fetch('/certificates/42.pdf')).blob();
  await printPdf(pdf, { title: 'Certificate 42', page: { size: 'A4', orientation: 'landscape' } });
}
await printHtml(reportCardHtml, { title: 'Report card', page: { size: 'A4', margins: 12, color: 'mono' } });
```

An app that writes its own printer commands sends them as they are, and opens the cash drawer
when a cash payment is taken:

```ts
import { getPrinterStatus, openDrawer, printRaw } from './koshi-webprint';

await printRaw('zpl', '^XA^FO40,40^A0N,40,40^FDShelf A-12^FS^XZ', { title: 'Label A-12' }); // to the label printer
await printRaw('escpos', receiptBytes, { title: 'Receipt 42' }); // to the receipt printer
if (found.status.printer.drawer) await openDrawer();

const printer = await getPrinterStatus('receipts');
if (printer.ready === false) showWarning(printer.message); // "TVS RP3160 is out of paper."
```

How a document looks is the app's to decide, so changing it never needs a new version on every
computer. `getPrinters()` lists the computer's printers, for an app that lets people pick one per
kind of job and name it in the job's `printer`. Ask nothing of Koshi webPrint
until the person has chosen to print with it on that computer: a site reaching into the computer
can make the browser ask for permission, and nobody without Koshi webPrint should be asked.

[PROTOCOL.md](PROTOCOL.md) describes the requests and answers, for an app that would rather write
its own client.

## How it is kept safe

- It listens only on `127.0.0.1`: nothing on the network can reach it. A request addressed to any
  name other than `127.0.0.1`, `localhost` or `[::1]` is refused, so a site that points its own
  name at this computer gets nowhere.
- It prints only for the sites allowed on its page. The browser names a page's site in `Origin`,
  which the page cannot change; every other site is refused before anything is printed, and is
  told nothing it can read.
- Its own page changes nothing for another site: a change must come from the page itself (its
  `Origin`, and `Sec-Fetch-Site`), the page runs no script, and it cannot be framed. A site can
  only ask, on that page, to be allowed; the person at the computer decides.
- It takes only print jobs as JSON, checked against a schema ([`src/protocol.ts`](src/protocol.ts)),
  and prints one at a time. A PDF or a picture must be what it says it is.
- Printer commands go only to a printer set up for them: ESC/POS to a receipt printer the person
  at the computer said takes it, label languages to the label printer, never to the office printer
  by default. The cash drawer opens only once someone at the computer has said one is plugged in.
- A web page is laid out by the browser in a profile of its own, thrown away after, so none of the
  person's sign-ins are there. Its scripts do not run, and it may load pictures, styles and fonts
  only from the site that sent it and from `https` addresses: never files on the computer.

## Building it, and releasing it

On any computer with [Bun](https://bun.sh):

```powershell
bun install
bun test
bun run package
```

`bun run package` builds for every system at once, from any one of them, in `dist/`:

- `koshi-webprint-setup.exe`: Koshi webPrint and its installer in one program, with its icon and
  no console window;
- `koshi-webprint-macos.zip`: an app holding the program for Apple silicon and for Intel, which
  runs the one for the Mac it is on;
- `koshi-webprint-linux-x64.tar.gz` and `koshi-webprint-linux-arm64.tar.gz`: the program in a
  folder.

`bun run package windows` (or `macos`, or `linux`) builds just one.
[`test/linux/test.sh`](test/linux/test.sh) tries the Linux program against a real CUPS in Docker
(its first lines say how). The logo is
`assets/logo.svg`; after changing it, `bun scripts/icons.ts` draws the icon's PNGs from it with
Microsoft Edge. The programs are offered as a GitHub release. With the GitHub CLI signed in:

```powershell
bun run release
```

It creates the release `v<version>` from `package.json`, with all four files (or replaces them, for
a version already released), so raise the version first. The addresses apps link to,
`releases/latest/download/…`, always give the newest.

To try it from the source, saving jobs to a folder rather than printing.
`KOSHI_WEBPRINT_SANDBOX=<folder>` makes `install` and `uninstall` use that folder instead of the
real places (and, on Windows, a registry key of their own; on macOS, no LaunchAgent is loaded):

```powershell
bun src/main.ts setup --config .\dev-agent.json --site http://localhost:5173 --folder .\receipts
bun src/main.ts run --config .\dev-agent.json
```
