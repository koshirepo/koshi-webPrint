import { describe, expect, test } from 'bun:test';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import { conditionOf, escposCondition, escposProblems, fromSpooler, labelCondition, spoolerProblems, tsplProblems, zplProblems } from '../src/condition';

/** A stand-in for a printer's raw port: answers what it is sent as `reply` says, or never. */
function fakePort(reply: (received: Buffer, socket: Socket) => void): Promise<{ port: number; received: Buffer[]; close: () => void }> {
  return new Promise((resolve) => {
    const received: Buffer[] = [];
    const server = createServer((socket) => {
      socket.on('data', (chunk) => {
        received.push(Buffer.from(chunk));
        reply(Buffer.from(chunk), socket);
      });
      socket.on('error', () => {});
    });
    server.listen(0, '127.0.0.1', () => resolve({ port: (server.address() as AddressInfo).port, received, close: () => server.close() }));
  });
}

const printer = { kind: 'network' as const, name: 'Counter' };

describe('what a printer says', () => {
  test('is put in words, with what stops it printing first told apart from warnings', () => {
    expect(conditionOf(printer, [], null)).toEqual({ printer, ready: true, problems: [], jobs: null, message: 'Counter is ready.' });
    expect(conditionOf(printer, ['paper-low'], null)).toMatchObject({ ready: true, message: 'Counter is running low on paper.' });
    expect(conditionOf(printer, ['cover-open', 'paper-out', 'paper-out'], null)).toMatchObject({ ready: false, problems: ['cover-open', 'paper-out'], message: 'Counter has its cover open and is out of paper.' });
    expect(conditionOf(printer, [], 2)).toMatchObject({ message: 'Counter is ready, with 2 jobs waiting.' });
    expect(conditionOf(printer, [], null, false)).toMatchObject({ ready: null, message: 'Counter does not say whether it is ready.' });
  });
});

describe("Windows' queue", () => {
  test('its flags are problems, and "Use Printer Offline" is offline', () => {
    expect(spoolerProblems(0, 0)).toEqual([]);
    expect(spoolerProblems(0x10 | 0x400000, 0)).toEqual(['paper-out', 'cover-open']);
    expect(spoolerProblems(0x80 | 0x1000, 0)).toEqual(['offline']);
    expect(spoolerProblems(0x1 | 0x20000, 0)).toEqual(['paused', 'ink-low']);
    // Printing, busy, warming up: nothing wrong.
    expect(spoolerProblems(0x400 | 0x200 | 0x10000, 0)).toEqual([]);
    expect(spoolerProblems(0, 0x400)).toEqual(['offline']);
  });

  test('a printer that is not there, or one with jobs waiting', () => {
    expect(fromSpooler('windows', { name: 'TVS RP3160', found: false })).toMatchObject({ ready: false, problems: ['not-found'], message: 'TVS RP3160 is not on this computer.' });
    expect(fromSpooler('windows', { name: 'TVS RP3160', found: true, status: 0, attributes: 0, jobs: 3 })).toEqual({
      printer: { kind: 'windows', name: 'TVS RP3160' },
      ready: true,
      problems: [],
      jobs: 3,
      message: 'TVS RP3160 is ready, with 3 jobs waiting.',
    });
  });
});

describe('a receipt printer on the network', () => {
  test("answers DLE EOT in single bytes, read as Epson's manuals give them", () => {
    expect(escposProblems(Uint8Array.from([0x16, 0x12, 0x12]))).toEqual([]);
    // Cover open, and stopped for it.
    expect(escposProblems(Uint8Array.from([0x1e, 0x16, 0x12]))).toEqual(['cover-open']);
    // Paper end on the sensor, and stopped for it.
    expect(escposProblems(Uint8Array.from([0x1e, 0x32, 0x72]))).toEqual(['paper-out']);
    expect(escposProblems(Uint8Array.from([0x16, 0x12, 0x1e]))).toEqual(['paper-low']);
    // Offline for no reason it gives.
    expect(escposProblems(Uint8Array.from([0x1e, 0x12, 0x12]))).toEqual(['offline']);
    // Not an answer: a printer that does not speak ESC/POS, or nothing at all.
    expect(escposProblems(Uint8Array.from([0x41]))).toBeNull();
    expect(escposProblems(new Uint8Array())).toBeNull();
  });

  test('is asked over its raw port', async () => {
    const fake = await fakePort((chunk, socket) => {
      // One answer for each DLE EOT asked: out of paper.
      for (let at = 0; at + 2 < chunk.length; at += 3) socket.write(Buffer.from([{ 1: 0x1e, 2: 0x32, 4: 0x72 }[chunk[at + 2]!] ?? 0x12]));
    });
    try {
      const condition = await escposCondition(printer, '127.0.0.1', fake.port);
      expect(condition).toMatchObject({ ready: false, problems: ['paper-out'], message: 'Counter is out of paper.' });
      expect(Array.from(Buffer.concat(fake.received))).toEqual([0x10, 0x04, 0x01, 0x10, 0x04, 0x02, 0x10, 0x04, 0x04]);
    } finally {
      fake.close();
    }
  });

  test('that answers nothing is not called ready, and one that is not there is offline', async () => {
    const silent = await fakePort(() => {});
    try {
      expect(await escposCondition(printer, '127.0.0.1', silent.port)).toMatchObject({ ready: null, message: 'Counter answers on the network, but does not say whether it has paper.' });
    } finally {
      silent.close();
    }
    const gone = await fakePort(() => {});
    gone.close();
    await Bun.sleep(20);
    expect(await escposCondition(printer, '127.0.0.1', gone.port)).toMatchObject({ ready: false, problems: ['offline'], message: 'Counter could not be reached on the network: check that it is switched on and connected.' });
  }, 10_000);
});

const HS = (paper: string, pause: string, head: string, ribbon: string, transfer: string) =>
  `\x02030,${paper},${pause},1245,000,0,0,0,000,0,0,0\x03\r\n\x02001,0,${head},${ribbon},${transfer},2,6,0,00000000,1,000\x03\r\n\x021234,0\x03\r\n`;

describe('a label printer on the network', () => {
  test('in ZPL says from ~HS what is wrong, a ribbon only when it prints with one', () => {
    expect(zplProblems(HS('0', '0', '0', '0', '0'))).toEqual([]);
    expect(zplProblems(HS('1', '1', '1', '0', '0'))).toEqual(['paper-out', 'paused', 'cover-open']);
    expect(zplProblems(HS('0', '0', '0', '1', '1'))).toEqual(['ribbon-out']);
    expect(zplProblems(HS('0', '0', '0', '1', '0'))).toEqual([]);
    expect(zplProblems('garbage')).toBeNull();
  });

  test('in TSPL says from ESC !? what is wrong, printing being nothing wrong', () => {
    expect(tsplProblems(Uint8Array.from([0x00]))).toEqual([]);
    expect(tsplProblems(Uint8Array.from([0x20]))).toEqual([]);
    expect(tsplProblems(Uint8Array.from([0x05]))).toEqual(['cover-open', 'paper-out']);
    expect(tsplProblems(Uint8Array.from([0x18]))).toEqual(['ribbon-out', 'paused']);
    expect(tsplProblems(new Uint8Array())).toBeNull();
  });

  test('is asked in its language over its raw port', async () => {
    const zebra = await fakePort((chunk, socket) => {
      if (chunk.toString('latin1').startsWith('~HS')) socket.write(HS('1', '0', '0', '0', '0'));
    });
    const tsc = await fakePort((chunk, socket) => {
      if (chunk[0] === 0x1b && chunk[1] === 0x21 && chunk[2] === 0x3f) socket.write(Buffer.from([0x01]));
    });
    try {
      expect(await labelCondition({ kind: 'network', name: 'Zebra' }, '127.0.0.1', zebra.port, 'zpl')).toMatchObject({ ready: false, problems: ['paper-out'] });
      expect(await labelCondition({ kind: 'network', name: 'TSC' }, '127.0.0.1', tsc.port, 'tspl')).toMatchObject({ ready: false, problems: ['cover-open'], message: 'TSC has its cover open.' });
    } finally {
      zebra.close();
      tsc.close();
    }
  });

  test('in a language with no status command is only asked whether it answers', async () => {
    const quiet = await fakePort(() => {});
    try {
      const condition = await labelCondition({ kind: 'network', name: 'SATO' }, '127.0.0.1', quiet.port, 'sbpl');
      expect(condition).toMatchObject({ ready: null, problems: [], message: 'SATO answers on the network, but does not say whether it has labels.' });
      expect(quiet.received).toHaveLength(0);
    } finally {
      quiet.close();
    }
  });
});
