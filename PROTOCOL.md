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
{ "agent": "print-companion", "version": "0.3.0", "protocol": 1, "printer": { "kind": "windows", "name": "EPSON TM-T82" } }
```

- `agent` is always `print-companion`: check it, since another program could answer on the port.
- `protocol` is raised when what the companion takes changes in a way an older app or companion
  cannot follow. This page is version 1.
- `printer.kind` is `windows` (a printer on the computer), `network` (an ESC/POS receipt printer
  on the network) or `folder` (no printer: jobs are saved as text files). `printer.name` is how the
  companion's page names it.

Every answer also carries `X-Print-Companion: <version>`.

## `POST /print`

Send the job as JSON (`Content-Type: application/json`, at most 512 KB). The companion prints
jobs one at a time, in the order they arrive, and answers once the job is printed (or handed to
Windows' queue), so allow a minute or more before giving up on an answer.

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

### Answers

| Status | Body                                                    | Means                                                                      |
| ------ | ------------------------------------------------------- | -------------------------------------------------------------------------- |
| `200`  | `{ "ok": true }`                                        | Printed.                                                                   |
| `400`  | `{ "error": "invalid_job", "message": "…" }`            | The body is not JSON.                                                      |
| `413`  | `{ "error": "too_large", "message": "…" }`              | Over 512 KB.                                                               |
| `415`  | `{ "error": "unsupported_media_type", "message": "…" }` | Not sent as `application/json`.                                            |
| `422`  | `{ "error": "invalid_job", "message": "…" }`            | Not a job this companion can print: wrong fields, or a newer protocol.     |
| `502`  | `{ "error": "print_failed", "message": "…" }`           | The printer did not print it: offline, out of paper, not found. Show `message`; it is written for the person at the computer. |
