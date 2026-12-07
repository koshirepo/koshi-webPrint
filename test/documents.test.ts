import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { documentJob, pageOptions } from '../src/protocol';
import { fileJob, findBrowser, htmlForPrinting, htmlLayout, htmlPolicy, laidOutJob, marginsOf, paperOf, printDocumentOnWindows, saveDocumentToFolder, testPageHtml } from '../src/documents';

const folder = mkdtempSync(join(tmpdir(), 'print-companion-documents-'));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

const page = (raw: unknown) => pageOptions.parse(raw);
const PDF = Buffer.from('%PDF-1.7\n%fake\n').toString('base64');
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64');

describe('the page a job asks for', () => {
  test('is paper by name, or a size, turned as asked', () => {
    expect(paperOf(page({}))).toBeNull();
    expect(paperOf(page({ size: 'A4' }))).toEqual({ name: 'A4', width: 210, height: 297 });
    expect(paperOf(page({ size: 'A5', orientation: 'landscape' }))).toEqual({ name: 'A5', width: 210, height: 148 });
    expect(paperOf(page({ size: { width: 100, height: 50 } }))).toEqual({ width: 100, height: 50 });
    expect(paperOf(page({ size: { width: 100, height: 50 }, orientation: 'portrait' }))).toEqual({ width: 50, height: 100 });
  });

  test('has margins all round, or each its own', () => {
    expect(marginsOf(page({}))).toBeNull();
    expect(marginsOf(page({ margins: 12 }))).toEqual({ top: 12, right: 12, bottom: 12, left: 12 });
    expect(marginsOf(page({ margins: { top: 20 } }))).toEqual({ top: 20, right: 0, bottom: 0, left: 0 });
  });
});

describe('a web page', () => {
  test('is laid out on the paper the printer has, unless the job names one', () => {
    expect(htmlLayout(page({}), { width: 80, height: 297 })).toEqual({ paper: { width: 80, height: 297 }, given: false, margins: null });
    expect(htmlLayout(page({}), null)).toEqual({ paper: { width: 210, height: 297 }, given: false, margins: null });
    expect(htmlLayout(page({ orientation: 'landscape' }), { width: 215.9, height: 279.4 })).toEqual({ paper: { width: 279.4, height: 215.9 }, given: true, margins: null });
    expect(htmlLayout(page({ size: 'A5', margins: 5 }), { width: 80, height: 297 })).toEqual({ paper: { name: 'A5', width: 148, height: 210 }, given: true, margins: { top: 5, right: 5, bottom: 5, left: 5 } });
  });

  test('keeps its own page size when the job names none, and gives way when it does', () => {
    const own = htmlForPrinting('<!DOCTYPE html><html><head><style>@page { size: A5 }</style></head><body>Hi</body></html>', htmlLayout(page({}), null), null);
    expect(own).toStartWith('<!DOCTYPE html><style>');
    // The default comes before the page's own rule, so the page's own wins.
    expect(own.indexOf('size: 210mm 297mm')).toBeLessThan(own.indexOf('size: A5'));
    expect(own).toEndWith('</html>');

    const asked = htmlForPrinting('<html><body>Hi</body></html>', htmlLayout(page({ size: 'A4', orientation: 'landscape', margins: { top: 10, left: 15 } }), null), null);
    expect(asked).toEndWith('<style>@page { size: 297mm 210mm; }@page { margin: 10mm 0mm 0mm 15mm; }</style>');
  });

  test('reads its addresses from the site that sent it, unless it says otherwise', () => {
    const layout = htmlLayout(page({}), null);
    expect(htmlForPrinting('<img src="/logo.png">', layout, 'https://app.example.com')).toStartWith('<base href="https://app.example.com/"><style>');
    expect(htmlForPrinting('<base href="https://cdn.example.com/"><img src="logo.png">', layout, 'https://app.example.com')).not.toContain('app.example.com');
    expect(htmlForPrinting('<p>hi</p>', layout, null)).not.toContain('<base');
  });

  test('prints its backgrounds, as on screen', () => {
    expect(htmlForPrinting('<p>hi</p>', htmlLayout(page({}), null), null)).toContain('print-color-adjust: exact');
  });

  test('runs no script, and loads nothing from this computer', () => {
    const policy = htmlPolicy('http://localhost:5173');
    expect(policy).toContain("default-src 'none'");
    expect(policy).not.toContain('script-src');
    expect(policy).toContain('img-src data: blob: https: http://localhost:5173');
    expect(policy).not.toContain('file:');
    expect(htmlPolicy(null)).toContain('img-src data: blob: https:;');
  });

  test('is printed at its own size on the paper it was laid out for', () => {
    const job = documentJob.parse({ title: 'Letter', document: { type: 'html', html: '<p>x</p>' }, page: { size: 'A4', margins: 20, color: 'mono' } });
    const settings = laidOutJob(job, htmlLayout(job.page, null));
    expect(settings).toMatchObject({ type: 'pdf', paper: { name: 'A4', width: 210, height: 297 }, orientation: 'auto', margins: { top: 0, right: 0, bottom: 0, left: 0 }, scale: 'actual', color: 'mono' });
    expect(laidOutJob(job, htmlLayout(page({}), { width: 80, height: 200 })).paper).toBeNull();
  });
});

describe('a PDF or a picture', () => {
  test('is made smaller to fit when it is larger than the paper, unless the job says otherwise', () => {
    const job = documentJob.parse({ title: 'Report', document: { type: 'pdf', data: PDF } });
    expect(fileJob(job, 'pdf')).toEqual({ title: 'Report', copies: 1, type: 'pdf', paper: null, orientation: 'auto', margins: { top: 0, right: 0, bottom: 0, left: 0 }, scale: 'shrink', color: null, duplex: null });
    const asked = documentJob.parse({ title: 'Report', document: { type: 'pdf', data: PDF }, page: { scale: 'fit', orientation: 'portrait', duplex: 'long-edge' }, copies: 3 });
    expect(fileJob(asked, 'pdf')).toMatchObject({ copies: 3, orientation: 'portrait', scale: 'fit', duplex: 'long-edge' });
  });
});

describe('a folder', () => {
  test('keeps a PDF as a PDF and a picture as a picture', async () => {
    const pdf = await saveDocumentToFolder(documentJob.parse({ title: 'Report card', document: { type: 'pdf', data: PDF } }), folder, null);
    const png = await saveDocumentToFolder(documentJob.parse({ title: 'Logo', document: { type: 'image', data: PNG } }), folder, null);
    expect(pdf).toEndWith('-Report-card.pdf');
    expect(readFileSync(pdf, 'utf8')).toStartWith('%PDF-');
    expect(png).toEndWith('-Logo.png');
    expect(readdirSync(folder)).toHaveLength(2);
  });
});

describe('the test page', () => {
  test('names the printer, written safely', () => {
    const html = testPageHtml('Office <printer>', '7/12/2026');
    expect(html).toContain('Office &#60;printer&#62;');
    expect(html).not.toContain('<script');
  });
});

describe('the browser that lays web pages out', () => {
  test('is Edge where Windows puts it, or else Chrome', () => {
    const programs = join(folder, 'Program Files');
    const edge = join(programs, 'Microsoft', 'Edge', 'Application', 'msedge.exe');
    const chrome = join(programs, 'Google', 'Chrome', 'Application', 'chrome.exe');
    const env = { ProgramFiles: programs, 'ProgramFiles(x86)': join(folder, 'none'), LOCALAPPDATA: join(folder, 'none') };
    expect(findBrowser(env)).toBeNull();
    mkdirSync(join(chrome, '..'), { recursive: true });
    writeFileSync(chrome, '');
    expect(findBrowser(env)).toBe(chrome);
    mkdirSync(join(edge, '..'), { recursive: true });
    writeFileSync(edge, '');
    expect(findBrowser(env)).toBe(edge);
  });
});

/**
 * On Windows, with PRINT_COMPANION_WINDOWS_TESTS=1: documents really printed, on Microsoft Print
 * to PDF into files, and web pages really laid out by Edge. Never on any other printer.
 */
const onWindows = process.platform === 'win32' && process.env.PRINT_COMPANION_WINDOWS_TESTS === '1';
describe.skipIf(!onWindows)('on Windows', () => {
  const PDF_PRINTER = 'Microsoft Print to PDF';
  const html = '<!doctype html><html><head><title>t</title></head><body><h1>Certificate</h1><script>document.title = "ran"</script></body></html>';

  test('a web page is laid out as a PDF of the size asked for', async () => {
    const file = await saveDocumentToFolder(documentJob.parse({ title: 'Certificate', document: { type: 'html', html }, page: { size: 'A5', orientation: 'landscape' } }), folder, null);
    const text = readFileSync(file, 'latin1');
    expect(text).toStartWith('%PDF-');
    expect(text).toMatch(/\/MediaBox\s*\[0 0 59[45]\.\d+ 4(19|20)(\.\d+)?\]/);
  }, 60_000);

  test('a PDF, a picture and a web page print, each into a file', async () => {
    const pdf = await saveDocumentToFolder(documentJob.parse({ title: 'Source', document: { type: 'html', html } }), folder, null);
    const jobs = [
      documentJob.parse({ title: 'PDF', document: { type: 'pdf', data: readFileSync(pdf).toString('base64') }, page: { size: 'A4' }, copies: 2 }),
      documentJob.parse({ title: 'Picture', document: { type: 'image', data: readFileSync(join(import.meta.dir, '..', 'assets', 'icon-256.png')).toString('base64') }, page: { scale: 'fit', margins: 20 } }),
      documentJob.parse({ title: 'Web page', document: { type: 'html', html }, page: { size: 'A5', orientation: 'landscape', margins: 10 } }),
    ];
    for (const [index, job] of jobs.entries()) {
      const out = join(folder, `printed-${index}.pdf`);
      await printDocumentOnWindows(job, PDF_PRINTER, null, out);
      expect(existsSync(out) && statSync(out).size > 1000).toBe(true);
    }
  }, 180_000);

  test('a printer that is not there is said so', async () => {
    const job = documentJob.parse({ title: 'x', document: { type: 'image', data: readFileSync(join(import.meta.dir, '..', 'assets', 'icon-48.png')).toString('base64') } });
    await expect(printDocumentOnWindows(job, 'No Such Printer 12345', null, join(folder, 'never.pdf'))).rejects.toThrow("There is no printer called 'No Such Printer 12345' on this computer.");
  }, 60_000);
});
