# Print Companion

A small Windows program that lets a web app print straight away, with no print dialog. The app
hands a document to the companion on the same computer, and it prints at once on the printer
chosen there. Any web app can use it, installed or not as a PWA, once the person at the computer
has allowed its site.

It prints:

- **receipts, slips and tickets**, which the app sends as lines (a heading, a label with its
  amount, a rule), laid out for the printer: a receipt roll or a page;
- **PDFs, pictures (PNG, JPEG) and web pages**: certificates, report cards, letters, with the
  paper size, orientation, margins, scaling, colour and two-sided printing the app asks for. A web
  page is laid out by Microsoft Edge, which every Windows computer has, as it would print from the
  browser.

Each has its own printer, chosen on the companion's page, or named by the app for a job:

- **a printer on the computer**: any page printer (A4, A5) or a receipt printer that has a Windows
  driver, printing through the driver like any other program;
- **a receipt printer on the network**, for receipts: an ESC/POS printer (Epson, TVS, Xprinter and
  most others) on its raw port, 9100, with no driver. The paper is cut after each job;
- **a folder**: no printer, each job saved as a file (text, PDF or picture). For trying it out.

## Setting up a computer

1. Download [`print-companion-setup.exe`](https://github.com/koshirepo/print-companion/releases/latest/download/print-companion-setup.exe)
   (a web app that uses the companion usually offers it), open it, and choose **Yes**. It installs
   for this Windows user, with no administrator: in the Start menu, in Settings > Apps (to
   uninstall it), and starting at every sign-in. Its settings page opens.
   The program is not signed yet, so Windows may say it protected the computer: choose **More
   info**, then **Run anyway**.
2. On the companion's page, choose the printer for receipts and the printer for pages (the same
   one, unless you choose another), and print a test page on each.
3. In the web app, choose its **Connect** (or open the companion's page and add the app's address).
   The companion's page asks whether that site may print: choose **Allow**. The browser may ask
   whether the site may use devices on this computer or your network: allow it.

The companion's page is always at `http://127.0.0.1:17777` on that computer, and in the Start menu
as **Print Companion**: the printers, the sites that may print, and test pages. Its setup is kept in
`%LOCALAPPDATA%\Print Companion\print-companion.json`, with a log of what was printed and refused in
`print-companion.log` beside it.

### Installing on many computers

The same program installs without asking, from a command line or a deployment tool, set up at once
(`--help` lists every option):

```powershell
print-companion-setup.exe install --site https://app.example.com --printer "EPSON TM-T82" | Out-Host
print-companion-setup.exe install --site https://app.example.com --network 192.168.1.50 --columns 32 --page-printer "HP LaserJet" | Out-Host
```

`https://*.example.com` lets every subdomain of a site print, for a computer that several of an
app's tenants share. Uninstall with
`"%LOCALAPPDATA%\Programs\Print Companion\print-companion.exe" uninstall --quiet`.
The program has no console window, so `| Out-Host` is what shows what it says. For support,
`print-companion.exe print <file>` prints a PDF, a picture or a web page as an app would, and
`test pages` prints the test page for documents.

## Printing from a web app

[`client/print-companion.ts`](client/print-companion.ts) is a ready client: one file, no
dependencies. Copy it into the app.

```ts
import { check, connectUrl, DOWNLOAD_URL, print } from './print-companion';

const found = await check();
if (found.state === 'not-installed') window.open(DOWNLOAD_URL); // offer the installer
if (found.state === 'not-connected') window.open(connectUrl()); // the person allows this site
if (found.state === 'ready') {
  await print({
    title: 'Receipt 42',
    lines: [
      { kind: 'text', text: 'Greenwood Store', align: 'center', bold: true, large: true },
      { kind: 'rule' },
      { kind: 'pair', left: 'Notebook x 2', right: '120.00' },
      { kind: 'pair', left: 'Total', right: '120.00', bold: true },
    ],
  });
}
```

A receipt is laid out as lines, and the companion puts them on paper as its printer needs. A
finished document goes as it is:

```ts
import { printHtml, printPdf, supports } from './print-companion';

if (supports(found.status, 'pdf')) {
  const pdf = await (await fetch('/certificates/42.pdf')).blob();
  await printPdf(pdf, { title: 'Certificate 42', page: { size: 'A4', orientation: 'landscape' } });
}
await printHtml(reportCardHtml, { title: 'Report card', page: { size: 'A4', margins: 12, color: 'mono' } });
```

How a document looks is the app's to decide, so changing it never needs a new companion on every
computer. `getPrinters()` lists the computer's printers, for an app that lets people pick one per
kind of job and name it in the job's `printer`. Ask nothing of the companion
until the person has chosen to print with it on that computer: a site reaching into the computer
can make the browser ask for permission, and nobody without the companion should be asked.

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
- A web page is laid out by Edge in a profile of its own, thrown away after, so none of the
  person's sign-ins are there. Its scripts do not run, and it may load pictures, styles and fonts
  only from the site that sent it and from `https` addresses: never files on the computer.

## Building it, and releasing it

On any computer with [Bun](https://bun.sh):

```powershell
bun install
bun test
bun run package
```

`bun run package` writes `dist/print-companion-setup.exe`: the companion and its installer in one
program, with its icon (`assets/`) and no console window. At over 80 MB it is kept out of git, and
offered as a GitHub release instead. With the GitHub CLI signed in:

```powershell
bun run release
```

It creates the release `v<version>` from `package.json` (or replaces its file, for a version already
released), so raise the version first. The address apps link to, `releases/latest/download/…`,
always gives the newest.

To try it from the source, saving jobs to a folder rather than printing.
`PRINT_COMPANION_SANDBOX=<folder>` makes `install` and `uninstall` use that folder and a registry
key of their own instead of the real places:

```powershell
bun src/main.ts setup --config .\dev-agent.json --site http://localhost:5173 --folder .\receipts
bun src/main.ts run --config .\dev-agent.json
```
