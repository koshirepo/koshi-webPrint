# Koshi webPrint protocol, version 1

What a web app sends to Koshi webPrint, and what it answers. [`client/koshi-webprint.ts`](client/koshi-webprint.ts)
does all of this; this page is for an app that would rather write its own client.
[`src/protocol.ts`](src/protocol.ts) is the schema Koshi webPrint checks every job against.

## Where it is

`http://127.0.0.1:17777` on the same computer as the browser, unless it was set up on another port
(`--port`). Always `127.0.0.1`: Koshi webPrint answers no other address, and refuses a request whose
`Host` names anything other than `127.0.0.1`, `localhost` or `[::1]` (`421`).

## Who may use it

Koshi webPrint prints only for the sites the person at the computer allowed on its page. It reads
the site from `Origin`, which the browser sets and the page cannot change, so requests must be
made with `fetch` from the app's page (with `credentials: 'omit'`; nothing needs a cookie).

- A site that is not allowed gets `403` with nothing it can read: no CORS headers, so the browser
  shows it a network error, the same as when Koshi webPrint is not running.
- An allowed site gets `Access-Control-Allow-Origin` with its own origin on every answer.
- Koshi webPrint answers CORS preflights (`OPTIONS`) for `GET` and `POST` with `Content-Type`, and
  Chrome's Private Network Access preflight (`Access-Control-Allow-Private-Network: true`), which
  a public site needs to reach this computer. The browser may ask the person whether the site may
  reach devices on the computer or the network the first time.

An entry may be a whole site (`https://app.example.com`) or every subdomain of one
(`https://*.example.com`), but not of a name under which anyone can have a site: a top-level name
(`https://*.com`), a country's second level (`https://*.co.in`) or a hosting service's
(`https://*.github.io`, `https://*.vercel.app`) is refused.

### Asking to be allowed

Send the person to Koshi webPrint's page with the app's origin:

```
http://127.0.0.1:17777/settings?site=https%3A%2F%2Fapp.example.com
```

The page asks them whether that site may print, and they choose **Allow** or **Not now**. A site
cannot allow itself: changes on that page are taken only from the page itself. When they come
back, check the status again. Open the page as a page (a link, `window.open`): loaded any other way
(a picture, a frame, `fetch`), it answers `403`.

### Telling "not installed" from "not allowed"

A site that is not allowed cannot read any answer, so a `GET /status` that fails means either.
`GET /favicon.ico` with `mode: 'no-cors'` resolves when Koshi webPrint is running (allowed or not)
and fails when none is: offer the installer in the second case, the page above in the first.

## `GET /status`

```json
{
  "agent": "koshi-webprint",
  "version": "0.5.0",
  "protocol": 1,
  "features": ["lines", "pdf", "image", "html", "printers", "page-options", "raw", "drawer", "printer-status"],
  "printer": { "kind": "network", "name": "192.168.1.50:9100", "escpos": true, "drawer": true },
  "pages": { "kind": "windows", "name": "EPSON L130 Series" },
  "labels": { "kind": "windows", "name": "TSC TE244", "language": "tspl" }
}
```

- `agent` is always `koshi-webprint`: check it, since another program could answer on the port.
- `protocol` is raised only when something an older app relies on changes. This page is version 1.
- `features` says what this version does, beyond printing lines: check it before sending a
  document (`pdf`, `image`, `html`), printer commands (`raw`), opening the cash drawer (`drawer`) or
  asking how a printer is (`printer-status`). A version from before documents (0.3) has no
  `features` and no `pages`: treat it as `["lines"]`, printing on `printer`. One from before printer
  commands (0.4) has no `labels`, and no `escpos` or `drawer` in `printer`: treat them as `null`,
  `false` and `false`.
- `printer` is where jobs laid out as lines print (receipts), and ESC/POS commands. `escpos` says
  it takes ESC/POS commands (a receipt printer); `drawer` that a cash drawer is plugged into it.
- `pages` is where documents print.
- `labels` is where label printers' commands print, with the printer's `language`; `null` when no
  label printer is set up.
- Each `kind` is `windows` (a printer on a Windows computer), `cups` (a printer on a Mac or a Linux
  computer, a CUPS queue), `network` (a receipt or label printer on the network, on its raw port)
  or `folder` (no printer: jobs are saved as files). `name` is how Koshi webPrint's page names it.
  Treat `windows` and `cups` alike: both are a printer on the computer, and a job names one by its
  `name` alone.

Every answer also carries `X-Koshi-WebPrint: <version>`.

## `GET /printers`

The printers on the computer, for an app that lets people choose one per kind of job (needs the
`printers` feature):

```json
{
  "printers": [
    { "name": "EPSON L130 Series", "default": true },
    { "name": "TVS RP3160", "default": false }
  ],
  "printer": { "kind": "windows", "name": "TVS RP3160", "escpos": true, "drawer": false },
  "pages": { "kind": "windows", "name": "EPSON L130 Series" },
  "labels": null
}
```

A job sent with `"printer": "<name>"` prints on that printer instead of the one set up for it.
Leave it out to print where the person at the computer chose, which suits most apps.

## `GET /printer-status`

How a printer is, as far as it tells: whether it can print now, and what is wrong (needs the
`printer-status` feature). `?for=receipts` (the default), `?for=pages` or `?for=labels` asks about
the printer set up for that; `?printer=<name>` about a printer on the computer by its name.

```json
{
  "printer": { "kind": "network", "name": "192.168.1.50:9100" },
  "ready": false,
  "problems": ["paper-out"],
  "jobs": null,
  "message": "192.168.1.50:9100 is out of paper."
}
```

| Field      | What it is                                                                                                       |
| ---------- | ---------------------------------------------------------------------------------------------------------------- |
| `ready`    | `true`: nothing it knows of stops it printing. `false`: something in `problems` does. `null`: it does not say.   |
| `problems` | Any of `not-found`, `offline`, `paused`, `paper-out`, `paper-jam`, `cover-open`, `ribbon-out`, `ink-out`, `output-full`, `error`, and the warnings `paper-low` and `ink-low`, which do not stop it yet. |
| `jobs`     | Jobs waiting in the computer's print queue for it; `null` for a printer without one (on the network, a folder). |
| `message`  | In words, for the person at the computer: show it as it is.                                                     |

What a printer tells depends on the printer:

- **A printer on the computer** is described by the computer's print queue (Windows', or CUPS on
  macOS and Linux), which knows what its driver and port tell it: much for most office printers,
  often only "offline" (and sometimes not even that) for a receipt printer. A queue stopped in
  CUPS is `paused`.
- **A receipt printer on the network** is asked itself, with ESC/POS's real-time status commands
  (`DLE EOT`), which most answer even when stopped: cover open, out of paper, paper running low.
  One that does not answer is `ready: null`; one that cannot be reached is `offline`.
  While Koshi webPrint is printing on it, it answers `ready: true` with "is printing" without asking it.
- **A label printer on the network** is asked in ZPL (`~HS`) or TSPL (`ESC !?`): out of paper or
  ribbon, head open, paused. In another language, only whether it can be reached.
- **A folder** is always ready.

`?for=labels` with no label printer set up answers `409` `not_set_up`, as below.

Asking a printer on the computer takes a second or two, so an answer is kept for 5 seconds and
given to everyone who asks meanwhile. An app showing whether the printer is ready can ask every
half minute or so.

## `POST /drawer`

Opens the cash drawer plugged into the receipt printer (needs the `drawer` feature), with no body.
The person at the computer says on Koshi webPrint's page that a drawer is plugged in, and which pin
it is wired to; `status.printer.drawer` tells an app whether one is. Koshi webPrint sends the
receipt printer ESC/POS's pulse (`ESC p`), in turn with the jobs it prints.

Answers `{ "ok": true }`, `409` `not_set_up` when no drawer is set up, or `502` `print_failed` when
the printer could not be reached. A printer cannot tell whether the drawer really opened.

## `POST /print`

Send the job as JSON (`Content-Type: application/json`, at most 34 MB). Koshi webPrint prints jobs
one at a time, in the order they arrive, and answers once the job is printed (or handed to
the computer's print queue), so allow a minute or more before giving up on an answer, and several for a long
document.

A job is laid out as lines (it has `lines`), a finished document (it has `document`), or the
printer's own commands (it has `raw`).

### Lines

```json
{
  "title": "Receipt 42",
  "copies": 1,
  "lines": [
    { "kind": "text", "text": "Greenwood Store", "align": "center", "bold": true, "large": true },
    { "kind": "rule" },
    { "kind": "pair", "left": "Notebook x 2", "right": "120.00" },
    { "kind": "gap" },
    { "kind": "pair", "left": "Total", "right": "120.00", "bold": true }
  ]
}
```

| Field    | What it is                                                           |
| -------- | -------------------------------------------------------------------- |
| `title`  | The job's name in the printer's queue. 1 to 100 characters.          |
| `lines`  | 1 to 400 lines, below.                                               |
| `copies` | 1 to 5. 1 if left out. Each copy is a page (or a cut) of its own.    |
| `printer` | A printer's name from `GET /printers`. Left out: the one set up for receipts. |

Lines:

| `kind` | Fields                                                                                     | What it prints                                                                                   |
| ------ | ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------ |
| `text` | `text` (up to 1000), `align` (`left`, `center`, `right`; `left`), `bold`, `large` (`false`) | A line of text, wrapped to the paper. `large` is twice the size.                                 |
| `pair` | `left`, `right` (up to 300 each), `bold`, `large` (`false`)                                | A label on the left and a value on the right; the value goes under the label when both don't fit. |
| `rule` |                                                                                            | A line across the paper.                                                                         |
| `gap`  |                                                                                            | Some space.                                                                                      |

Koshi webPrint lays the lines out for its printer: drawn through the driver for a printer on the
computer (on macOS and Linux, as a PDF the size of its paper), as ESC/POS commands for a network
receipt printer (with a cut after each copy) or for a printer on a Mac or Linux computer said to
take ESC/POS, or as plain text in a folder.

### Documents

A PDF, a picture or a web page, finished by the app: certificates, report cards, letters. They
print on the printer set up for pages (a printer on the computer, never a network receipt
printer), or in a folder as PDFs and pictures.

```json
{
  "title": "Certificate 42",
  "document": { "type": "pdf", "data": "JVBERi0xLjcK…" },
  "page": { "size": "A4", "orientation": "landscape", "margins": 0, "color": "color" },
  "copies": 1
}
```

| Field      | What it is                                                                         |
| ---------- | ---------------------------------------------------------------------------------- |
| `title`    | The job's name in the printer's queue. 1 to 100 characters.                        |
| `document` | What to print, below.                                                              |
| `page`     | How it goes on the paper, below. Everything in it may be left out.                 |
| `copies`   | 1 to 5. 1 if left out. Copies come out in order, as one job.                       |
| `printer`  | A printer's name from `GET /printers`. Left out: the one set up for pages.        |

`document`:

| `type`  | Field  | What it prints                                                                                                   |
| ------- | ------ | ---------------------------------------------------------------------------------------------------------------- |
| `pdf`   | `data` | A PDF, in base64, plain or as a `data:` address. Up to 24 MB. Not one protected by a password.                   |
| `image` | `data` | A PNG or a JPEG picture, the same way.                                                                           |
| `html`  | `html` | A web page, laid out as the browser prints it, `@page` rules included. Up to 16 MB of text.                      |

A web page is laid out by Microsoft Edge, Google Chrome, Chromium or Brave on the computer
(Windows always has Edge; a Mac or Linux computer needs one of them), in a profile of its own that is thrown away after. Its scripts do not run. Pictures, styles and fonts load only from
the site that sent it, from `https` addresses and from `data:` addresses, never from files on the
computer; relative addresses are read from the site that sent it (a `<base>` in the page says
otherwise). Backgrounds print, as on screen.

`page`, all in millimetres:

| Field         | What it is                                                                                                                                                      |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `size`        | `A3`, `A4`, `A5`, `A6`, `Letter`, `Legal`, or `{ "width": 100, "height": 150 }`. Left out: the paper the printer is set up with. A paper the printer does not have by name is refused. |
| `orientation` | `portrait` or `landscape`. Left out: each page turned to suit, a wide page printed across the paper.                                                             |
| `margins`     | Blank space at the edges, 0 to 100: one number for all four, or `{ "top", "right", "bottom", "left" }`. For a web page, its `@page` margin.                      |
| `scale`       | `shrink`: smaller to fit when larger than the paper (PDFs and pictures, unless told otherwise); `fit`: as large as fits; `actual`: its own size (web pages, unless told otherwise). |
| `color`       | `color` or `mono`. Left out: as the printer is set up.                                                                                                           |
| `duplex`      | `one-sided`, `long-edge` or `short-edge`. Left out: as the printer is set up. Refused by a printer that cannot print on both sides.                               |

A web page is laid out on the paper `size` names, turned by `orientation`, and these overrule its
own `@page` size; with neither, its own `@page` size decides, or else the printer's paper. PDF
pages and pictures are drawn by Windows at up to 600 dots per inch, the printer's own resolution;
on macOS and Linux, CUPS draws them for the printer itself.

### Printer commands

Commands in the printer's own language, sent to it byte for byte, past any driver (needs the `raw`
feature): a receipt an app lays out itself in ESC/POS, with its own logo, barcodes or QR codes; a
label in ZPL or TSPL; a form for a dot-matrix printer.

```json
{
  "title": "Label A-12",
  "raw": { "language": "zpl", "text": "^XA^FO40,40^A0N,40,40^FDShelf A-12^FS^XZ" },
  "copies": 1
}
```

| Field     | What it is                                                                                                   |
| --------- | ------------------------------------------------------------------------------------------------------------ |
| `title`   | The job's name in the printer's queue. 1 to 100 characters.                                                  |
| `raw`     | `language`, and the commands as `data` (base64, plain or a `data:` address, up to 24 MB) or as `text`.      |
| `copies`  | 1 to 5. 1 if left out. The commands are sent that many times over, as one job.                              |
| `printer` | A printer's name from `GET /printers`. Left out: the printer set up for the language, below.                |

`text` is sent one byte for each character, so every character must be one of the first 256
(`"\u001b"` is ESC, `"é"` is the byte 0xE9). Anything else, such as UTF-8 text for a ZPL
printer set to `^CI28`, goes as `data`.

| `language` | For                                                   | Prints on, unless the job names a printer                                     |
| ---------- | ----------------------------------------------------- | ----------------------------------------------------------------------------- |
| `escpos`   | Receipt printers: Epson, TVS, Xprinter and most others | The printer for receipts, once the person at the computer has said it takes ESC/POS (always so for one on the network). |
| `zpl`      | Zebra label printers                                   | The printer for labels.                                                       |
| `epl`      | Older Zebra and Eltron label printers                  | The printer for labels.                                                       |
| `tspl`     | TSC, and most low-cost label printers                  | The printer for labels.                                                       |
| `cpcl`     | Zebra mobile printers                                  | The printer for labels.                                                       |
| `dpl`      | Honeywell Datamax label printers                       | The printer for labels.                                                       |
| `sbpl`     | SATO label printers                                    | The printer for labels.                                                       |
| `escp`     | Dot-matrix printers                                    | Only the printer the job names.                                               |
| `pcl`      | Laser printers                                         | Only the printer the job names.                                               |

Koshi webPrint does not read the commands: sent to a printer that speaks another language, they
print as stray letters, or nothing. A printer on the computer gets them through Windows' queue as
`RAW`; one whose driver is of the newer kind (a version 4 driver, such as Microsoft Print to PDF's)
would drop them, so the job is refused (`502`) and the message says to install the maker's driver
or Generic / Text Only. On macOS and Linux they go to the CUPS queue as `raw`, so the queue should
be a raw one (no driver), as receipt and label printers usually are. A printer on the network gets them on its raw port (9100 unless set up
otherwise). A folder keeps them as a file (`.bin` for ESC/POS, `.zpl`, `.tspl` and so on).

When the printer a job needs is not set up (no label printer, or a receipt printer not said to take
ESC/POS), Koshi webPrint answers `409` `not_set_up`, and its message says what to set up.

### A job for a printer that cannot print yet

A printer on the computer (`windows` or `cups`) takes a job even while it cannot print it: switched
off, out of paper, paused. The computer's print queue keeps the job, and it prints once the printer
can, which may be much later. Koshi webPrint asks the printer how it is while the job goes, and when
it cannot print, the answer says so (from 0.8):

```json
{
  "ok": true,
  "waiting": {
    "problems": ["offline"],
    "message": "EPSON L130 Series is offline: check that it is switched on and connected. The job waits in Windows’ print queue, and prints once the printer can."
  }
}
```

Show `message` as a warning, not as printed. A printer that does not say how it is (`ready: null`)
is not said to wait. A receipt or label printer on the network is not asked: one that cannot be
reached fails the job (`502`), and one that is stopped says so only through `GET /printer-status`.

A job is answered once it is printed, or given to the print queue, however long that takes (a long
PDF, a job waiting its turn behind others): wait as long as the client allows.

### Answers, for every job

| Status | Body                                                    | Means                                                                      |
| ------ | ------------------------------------------------------- | -------------------------------------------------------------------------- |
| `200`  | `{ "ok": true }`, and `waiting` when it waits           | Printed, or taken by the computer's print queue (see below).               |
| `400`  | `{ "error": "invalid_job", "message": "…" }`            | The body is not JSON.                                                      |
| `413`  | `{ "error": "too_large", "message": "…" }`              | Over 34 MB. Past 136 MB the answer is bare, without CORS.                  |
| `415`  | `{ "error": "unsupported_media_type", "message": "…" }` | Not sent as `application/json`.                                            |
| `409`  | `{ "error": "not_set_up", "message": "…" }`             | What the job needs is not set up on that computer: a printer for labels, a receipt printer that takes ESC/POS, a cash drawer. `message` says what to set up on Koshi webPrint's page. |
| `422`  | `{ "error": "invalid_job", "message": "…" }`            | Not a job this version can print: wrong fields, a file that is not what its `type` says, or something newer than this version. `message` names the field. |
| `502`  | `{ "error": "print_failed", "message": "…" }`           | The printer did not print it: offline, out of paper, not found, no such paper, a damaged PDF. Show `message`; it is written for the person at the computer. |
