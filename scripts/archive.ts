/**
 * The archives the macOS and Linux programs are offered in: a .zip for macOS, a .tar.gz for Linux.
 * Both keep each file's Unix permissions, so the programs in them may run once unpacked, which a
 * program downloaded on its own may not. Written here, so they can be made on any computer.
 */
import { deflateRawSync } from 'node:zlib';

export interface ArchiveEntry {
  /** Forward slashes; a folder ends with one. */
  path: string;
  data?: Uint8Array | string;
  /** Unix permissions, such as 0o755 for a program. */
  mode: number;
}

const bytesOf = (data: Uint8Array | string | undefined): Uint8Array => (data === undefined ? new Uint8Array(0) : typeof data === 'string' ? new Uint8Array(Buffer.from(data, 'utf8')) : data);

/* ------------------------------------ tar.gz ------------------------------------ */

function tarHeader(entry: ArchiveEntry, size: number, mtime: number): Uint8Array {
  const header = new Uint8Array(512);
  const put = (text: string, at: number, length: number) => header.set(Buffer.from(text.slice(0, length), 'utf8'), at);
  const octal = (value: number, length: number) => `${value.toString(8).padStart(length - 1, '0')}\0`;
  const isFolder = entry.path.endsWith('/');
  let name = entry.path;
  let prefix = '';
  if (Buffer.byteLength(name) > 100) {
    // A long name is split at a slash into a prefix and the rest.
    const cut = name.lastIndexOf('/', name.length - 2);
    prefix = name.slice(0, cut);
    name = name.slice(cut + 1);
    if (Buffer.byteLength(name) > 100 || Buffer.byteLength(prefix) > 155) throw new Error(`Too long a name for a tar archive: ${entry.path}`);
  }
  put(name, 0, 100);
  put(octal(entry.mode, 8), 100, 8);
  put(octal(0, 8), 108, 8); // owner
  put(octal(0, 8), 116, 8); // group
  put(octal(size, 12), 124, 12);
  put(octal(mtime, 12), 136, 12);
  put('        ', 148, 8); // the checksum, as spaces while it is summed
  put(isFolder ? '5' : '0', 156, 1);
  put('ustar\u000000', 257, 8);
  put(prefix, 345, 155);
  const sum = header.reduce((total, byte) => total + byte, 0);
  put(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8);
  return header;
}

/** A gzipped tar archive of the entries. */
export function tarGz(entries: readonly ArchiveEntry[], mtime = Math.floor(Date.now() / 1000)): Uint8Array {
  const parts: Uint8Array[] = [];
  for (const entry of entries) {
    const data = bytesOf(entry.data);
    parts.push(tarHeader(entry, data.length, mtime), data, new Uint8Array((512 - (data.length % 512)) % 512));
  }
  parts.push(new Uint8Array(1024)); // two empty blocks end it
  return Bun.gzipSync(Buffer.concat(parts));
}

/* -------------------------------------- zip -------------------------------------- */

/** A zip archive of the entries, each squeezed (deflated) unless that makes it no smaller. */
export function zip(entries: readonly ArchiveEntry[], when = new Date()): Uint8Array {
  const time = (when.getHours() << 11) | (when.getMinutes() << 5) | Math.floor(when.getSeconds() / 2);
  const date = ((when.getFullYear() - 1980) << 9) | ((when.getMonth() + 1) << 5) | when.getDate();
  const locals: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.path, 'utf8');
    const data = bytesOf(entry.data);
    const crc = Bun.hash.crc32(data);
    const squeezed = data.length > 0 ? deflateRawSync(data, { level: 9 }) : data;
    const deflated = squeezed.length < data.length;
    const stored = deflated ? squeezed : data;
    const method = deflated ? 8 : 0;
    const isFolder = entry.path.endsWith('/');

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed: 2.0
    local.writeUInt16LE(0x0800, 6); // names in UTF-8
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(stored.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, stored);

    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50, 0);
    record.writeUInt16LE((3 << 8) | 20, 4); // made on Unix, so its permissions count
    record.writeUInt16LE(20, 6);
    record.writeUInt16LE(0x0800, 8);
    record.writeUInt16LE(method, 10);
    record.writeUInt16LE(time, 12);
    record.writeUInt16LE(date, 14);
    record.writeUInt32LE(crc, 16);
    record.writeUInt32LE(stored.length, 20);
    record.writeUInt32LE(data.length, 24);
    record.writeUInt16LE(name.length, 28);
    record.writeUInt32LE((((isFolder ? 0o040000 : 0o100000) | entry.mode) << 16 | (isFolder ? 0x10 : 0)) >>> 0, 38);
    record.writeUInt32LE(offset, 42);
    central.push(record, name);
    offset += local.length + name.length + stored.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...locals, directory, end]));
}
