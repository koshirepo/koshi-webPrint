import { describe, expect, test } from 'bun:test';
import { countJobs, cupsProblems, lpCommand, lpFailure, lpOptions, mediaName, paperFromMedia, paperFromOptions, parseDefault, parseDestinations } from '../src/cups';
import { fileJob, laidOutJob, type DocumentSettings } from '../src/documents';
import { documentJob } from '../src/protocol';

describe('what CUPS says of its printers', () => {
  test('the printers it lists, and the default one', () => {
    expect(parseDestinations('labels\noffice\nreceipts\n')).toEqual(['labels', 'office', 'receipts']);
    expect(parseDestinations('labels accepting requests since Mon 07 Dec 2026\noffice accepting requests since Mon 07 Dec 2026\n', true)).toEqual(['labels', 'office']);
    expect(parseDestinations('')).toEqual([]);
    expect(parseDefault('system default destination: office\n')).toBe('office');
    expect(parseDefault('no system default destination\n')).toBeNull();
  });

  test('the paper a printer is set up with, by its PWG name or by a name CUPS knows', () => {
    expect(paperFromMedia('iso_a4_210x297mm')).toEqual({ width: 210, height: 297 });
    expect(paperFromMedia('na_letter_8.5x11in')).toEqual({ width: 215.9, height: 279.4 });
    expect(paperFromMedia('oe_roll-80mm_80x297mm,tray-1')).toEqual({ width: 80, height: 297 });
    expect(paperFromMedia('Letter')).toEqual({ width: 215.9, height: 279.4 });
    expect(paperFromMedia('X80MMY297MM')).toBeNull();
    expect(paperFromOptions("copies=1 device-uri=socket://10.0.0.5 media=iso_a5_148x210mm printer-info='Front desk' sides=one-sided")).toEqual({ width: 148, height: 210 });
    expect(paperFromOptions('copies=1 PageSize=A4 Resolution=203dpi')).toEqual({ width: 210, height: 297 });
    expect(paperFromOptions('copies=1')).toBeNull();
  });

  const ready = `printer office is idle.  enabled since Mon 07 Dec 2026 10:00:00 AM UTC
\tForm mounted:
\tDescription: office
\tAlerts: none
\tConnection: direct`;

  test('a printer that is ready has nothing wrong', () => {
    expect(cupsProblems(ready)).toEqual([]);
  });

  test('what its alerts say is wrong, and a stopped printer is paused', () => {
    const stopped = `printer office disabled since Mon 07 Dec 2026 10:05:00 AM UTC -
\tPaused
\tAlerts: media-empty-error marker-supply-low-warning cover-open-report cups-missing-filter-warning
\tConnection: direct`;
    expect(cupsProblems(stopped)).toEqual(['paused', 'paper-out', 'ink-low', 'cover-open']);
    expect(cupsProblems(ready.replace('Alerts: none', 'Alerts: media-jam-error,offline-report'))).toEqual(['paper-jam', 'offline']);
    expect(cupsProblems(ready.replace('Alerts: none', 'Alerts: fuser-over-temp-error'))).toEqual(['error']);
    expect(cupsProblems(ready.replace('Alerts: none', 'Alerts: toner-low-warning media-low-report'))).toEqual(['ink-low', 'paper-low']);
  });

  test('the jobs waiting, one to a line', () => {
    expect(countJobs('office-12 asha 1024 Mon 07 Dec 2026\noffice-13 asha 2048 Mon 07 Dec 2026\n')).toBe(2);
    expect(countJobs('')).toBe(0);
  });
});

describe('what CUPS is told', () => {
  const settings = (page: object, type: 'pdf' | 'image' = 'pdf'): DocumentSettings =>
    fileJob(documentJob.parse({ title: 'Invoice', document: { type, data: type === 'pdf' ? 'JVBERi0=' : 'iVBORw0KGgo=' }, page }), type);

  test('lp prints a file on the printer named, as many times as asked, with the title', () => {
    expect(lpCommand('/tmp/a.pdf', { printer: 'Front desk', title: 'Invoice 7', copies: 2, options: ['media=A4'] })).toEqual(['lp', '-d', 'Front desk', '-t', 'Invoice 7', '-n', '2', '-o', 'media=A4', '/tmp/a.pdf']);
    expect(lpCommand('/tmp/a.zpl', { title: 'Label', copies: 1, raw: true })).toEqual(['lp', '-t', 'Label', '-n', '1', '-o', 'raw', '/tmp/a.zpl']);
  });

  test('a document left to the printer is shrunk only when it does not fit', () => {
    expect(lpOptions(settings({}))).toEqual(['print-scaling=auto-fit']);
  });

  test('every page option becomes the IPP option CUPS knows', () => {
    expect(lpOptions(settings({ size: 'A5', orientation: 'landscape', scale: 'fit', color: 'mono', duplex: 'long-edge' }))).toEqual([
      'media=A5',
      'orientation-requested=4',
      'print-scaling=fit',
      'fit-to-page',
      'print-color-mode=monochrome',
      'ColorModel=Gray',
      'sides=two-sided-long-edge',
    ]);
    expect(lpOptions(settings({ scale: 'actual', color: 'color', duplex: 'one-sided', orientation: 'portrait' }))).toEqual(['orientation-requested=3', 'print-scaling=none', 'print-color-mode=color', 'sides=one-sided']);
  });

  test('a paper of its own is named in millimetres, upright', () => {
    expect(mediaName({ width: 100, height: 80 })).toBe('Custom.80x100mm');
    expect(mediaName({ width: 297, height: 210, name: 'A4' })).toBe('A4');
    expect(lpOptions(settings({ size: { width: 80, height: 200 } }))[0]).toBe('media=Custom.80x200mm');
  });

  test('margins go to a picture, in points; a PDF keeps its own', () => {
    expect(lpOptions(settings({ margins: 10 }, 'image'))).toEqual(['page-top=28', 'page-right=28', 'page-bottom=28', 'page-left=28', 'print-scaling=auto-fit']);
    expect(lpOptions(settings({ margins: 10 }))).toEqual(['print-scaling=auto-fit']);
  });

  test('a web page laid out as a PDF prints on the paper it was laid out for, at its own size', () => {
    const job = documentJob.parse({ title: 'Page', document: { type: 'html', html: '<p>x</p>' }, page: { size: 'A5' } });
    expect(lpOptions(laidOutJob(job, { paper: { width: 148, height: 210, name: 'A5' }, given: true, margins: null }))).toEqual(['media=A5', 'print-scaling=none']);
  });

  test('what CUPS says when it refuses a job, in words a person can act on', () => {
    expect(lpFailure('lp: Error - no default destination available.', undefined)).toBe('This computer has no default printer.');
    expect(lpFailure('lp: The printer or class does not exist.', 'Nope')).toBe("There is no printer called 'Nope' on this computer.");
    expect(lpFailure('lp: Destination "office" is not accepting jobs.', 'office')).toContain('is not taking jobs');
    expect(lpFailure('lp: something else\nmore', 'office')).toBe('lp: something else');
  });
});
