# Print Companion protocol, version 1

What a web app sends to Print Companion, and what it answers. [`client/print-companion.ts`](client/print-companion.ts)
does all of this; this page is for an app that would rather write its own client.
[`src/protocol.ts`](src/protocol.ts) is the schema the companion checks every job against.

## Where it is

`http://127.0.0.1:17777` on the same computer as the browser, unless it was set up on another port
(`--port`). Always `127.0.0.1`: the companion answers no other address, and refuses a request whose
`Host` names anything other than `127.0.0.1`, `localhost` or `[::1]` (`421`).

## Who may use it

The companion prints only for the sites the person at the computer allowed on its page. It reads
the site from `Origin`, which the browser sets and the page cannot change, so requests must be
made with `fetch` from the app's page (with `credentials: 'omit'`; nothing needs a cookie).

- A site that is not allowed gets `403` with nothing it can read: no CORS headers, so the browser
  shows it a network error, the same as when no companion is running.
- An allowed site gets `Access-Control-Allow-Origin` with its own origin on every answer.
- The companion answers CORS preflights (`OPTIONS`) for `GET` and `POST` with `Content-Type`, and
  Chrome's Private Network Access preflight (`Access-Control-Allow-Private-Network: true`), which
  a public site needs to reach this computer. The browser may ask the person whether the site may
  reach devices on the computer or the network the first time.

An entry may be a whole site (`https://app.example.com`) or every subdomain of one
(`https://*.example.com`).

### Asking to be allowed

Send the person to the companion's page with the app's origin:

```
http://127.0.0.1:17777/settings?site=https%3A%2F%2Fapp.example.com
```

The page asks them whether that site may print, and they choose **Allow** or **Not now**. A site
cannot allow itself: changes on that page are taken only from the page itself. When they come
back, check the status again.

### Telling "not installed" from "not allowed"

A site that is not allowed cannot read any answer, so a `GET /status` that fails means either.
`GET /favicon.ico` with `mode: 'no-cors'` resolves when a companion is running (allowed or not)
and fails when none is: offer the installer in the second case, the page above in the first.

## `GET /status`

```json
{
  "agent": "print-companion",
  "version": "0.4.0",
  "protocol": 1,
  "features": ["lines", "pdf", "image", "html", "printers", "page-options"],
  "printer": { "kind": "network", "name": "192.168.1.50:9100" },
  "pages": { "kind": "windows", "name": "EPSON L130 Series" }
}
```

- `agent` is always `print-companion`: check it, since another program could answer on the port.
- `protocol` is raised only when something an older app relies on changes. This page is version 1.
- `features` says what this companion prints, beyond lines: check it before sending a document.
  A companion from before documents (0.3) has no `features` and no `pages`: treat it as
  `["lines"]`, printing on `printer`.
- `printer` is where jobs laid out as lines print (receipts), `pages` where documents print. Each
  `kind` is `windows` (a printer on the computer), `network` (an ESC/POS receipt printer on the
  network) or `folder` (no printer: jobs are saved as files). `name` is how the companion's page
  names it.

Every answer also carries `X-Print-Companion: <version>`.

## `GET /printers`

The printers on the computer, for an app that lets people choose one per kind of job (needs the
`printers` feature):

```json
{
  "printers": [
    { "name": "EPSON L130 Series", "default": true },
    { "name": "TVS RP3160", "default": false }
  ],
  "printer": { "kind": "windows", "name": "TVS RP3160" },
  "pages": { "kind": "windows", "name": "EPSON L130 Series" }
}
```

A job sent with `"printer": "<name>"` prints on that printer instead of the one set up for it.
Leave it out to print where the person at the computer chose, which suits most apps.

## `POST /print`

Send the job as JSON (`Content-Type: application/json`, at most 34 MB). The companion prints jobs
one at a time, in the order they arrive, and answers once the job is printed (or handed to
Windows' queue), so allow a minute or more before giving up on an answer, and several for a long
document.

A job is either laid out as lines (it has `lines`), or a finished document (it has `document`).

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

The companion lays the lines out for its printer: drawn through the Windows driver for a printer
on the computer, as ESC/POS commands for a network receipt printer (with a cut after each copy),
or as plain text in a folder.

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

A web page is laid out by Microsoft Edge (or Google Chrome) on the computer, in a profile of its
own that is thrown away after. Its scripts do not run. Pictures, styles and fonts load only from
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
pages and pictures are drawn by Windows at up to 600 dots per inch, the printer's own resolution.

### Answers, for both

| Status | Body                                                    | Means                                                                      |
| ------ | ------------------------------------------------------- | -------------------------------------------------------------------------- |
| `200`  | `{ "ok": true }`                                        | Printed.                                                                   |
| `400`  | `{ "error": "invalid_job", "message": "…" }`            | The body is not JSON.                                                      |
| `413`  | `{ "error": "too_large", "message": "…" }`              | Over 34 MB.                                                                |
| `415`  | `{ "error": "unsupported_media_type", "message": "…" }` | Not sent as `application/json`.                                            |
| `422`  | `{ "error": "invalid_job", "message": "…" }`            | Not a job this companion can print: wrong fields, a file that is not what its `type` says, or something newer than the companion. `message` names the field. |
| `502`  | `{ "error": "print_failed", "message": "…" }`           | The printer did not print it: offline, out of paper, not found, no such paper, a damaged PDF. Show `message`; it is written for the person at the computer. |
