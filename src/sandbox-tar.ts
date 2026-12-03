/**
 * Minimal in-memory tar (POSIX ustar plus pax extended headers) for the
 * SIP-003 sandbox exchange. The runtime never extracts agent archives to disk:
 * it parses them here and accepts only regular files and directories.
 */

export type TarEntry =
  | { type: "file"; path: string; mode: number; content: Buffer }
  | { type: "directory"; path: string; mode: number };

export class TarFormatError extends Error {}

const block = 512;

function field(header: Buffer, offset: number, length: number): string {
  const raw = header.subarray(offset, offset + length);
  const end = raw.indexOf(0);
  return raw.subarray(0, end === -1 ? length : end).toString("utf8");
}

function octal(header: Buffer, offset: number, length: number): number {
  const raw = header.subarray(offset, offset + length);
  // GNU base-256 numbers set the high bit; never produced by the wrapper.
  if ((raw[0]! & 0x80) !== 0) throw new TarFormatError("Unsupported number");
  const text = raw
    .toString("latin1")
    .replace(/[\0 ]+$/g, "")
    .trim();
  if (text === "") return 0;
  if (!/^[0-7]+$/.test(text)) throw new TarFormatError("Malformed number");
  const value = parseInt(text, 8);
  if (!Number.isSafeInteger(value)) throw new TarFormatError("Number too big");
  return value;
}

function checksumOk(header: Buffer): boolean {
  let sum = 0;
  for (let i = 0; i < block; i++)
    sum += i >= 148 && i < 156 ? 0x20 : header[i]!;
  return sum === octal(header, 148, 8);
}

/** Parse pax records ("<len> key=value\n"); only path and size are honoured. */
function parsePax(data: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  let offset = 0;
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    if (space === -1) throw new TarFormatError("Malformed pax record");
    const length = Number(data.subarray(offset, space).toString("latin1"));
    if (!Number.isSafeInteger(length) || length <= space - offset)
      throw new TarFormatError("Malformed pax record");
    const record = data.subarray(space + 1, offset + length - 1);
    if (data[offset + length - 1] !== 0x0a)
      throw new TarFormatError("Malformed pax record");
    const eq = record.indexOf(0x3d);
    if (eq === -1) throw new TarFormatError("Malformed pax record");
    const key = record.subarray(0, eq).toString("utf8");
    out[key] = record.subarray(eq + 1).toString("utf8");
    offset += length;
  }
  return out;
}

/**
 * Parse a tar archive held in memory. Symlinks, hard links, devices, FIFOs
 * and every other member type are rejected, as are pax global headers.
 */
export function parseTar(archive: Buffer, maxEntries = 100_000): TarEntry[] {
  const entries: TarEntry[] = [];
  let offset = 0;
  let pax: Record<string, string> = {};
  while (offset + block <= archive.length) {
    const header = archive.subarray(offset, offset + block);
    if (header.every((byte) => byte === 0)) return entries;
    if (!checksumOk(header)) throw new TarFormatError("Bad header checksum");
    const type = String.fromCharCode(header[156]!) || "0";
    let size = octal(header, 124, 12);
    if (pax.size !== undefined) {
      if (!/^[0-9]+$/.test(pax.size)) throw new TarFormatError("Bad pax size");
      size = Number(pax.size);
    }
    const start = offset + block;
    const end = start + size;
    if (end > archive.length) throw new TarFormatError("Truncated archive");
    const data = archive.subarray(start, end);
    offset = start + Math.ceil(size / block) * block;
    if (type === "x") {
      pax = parsePax(data);
      continue;
    }
    const magic = field(header, 257, 6);
    if (magic !== "ustar") throw new TarFormatError("Not a ustar archive");
    const prefix = field(header, 345, 155);
    const name = field(header, 0, 100);
    const path = pax.path ?? (prefix ? `${prefix}/${name}` : name);
    pax = {};
    const mode = octal(header, 100, 8) & 0o7777;
    if (type === "0" || type === "\0") {
      entries.push({ type: "file", path, mode, content: Buffer.from(data) });
    } else if (type === "5") {
      entries.push({ type: "directory", path: path.replace(/\/+$/, ""), mode });
    } else {
      throw new TarFormatError(
        `Archive member ${JSON.stringify(path)} is not a regular file or directory`,
      );
    }
    if (entries.length > maxEntries)
      throw new TarFormatError("Too many archive members");
  }
  throw new TarFormatError("Archive has no end marker");
}

function writeOctal(
  header: Buffer,
  offset: number,
  length: number,
  value: number,
) {
  header.write(
    value.toString(8).padStart(length - 1, "0") + "\0",
    offset,
    "latin1",
  );
}

function paxRecord(key: string, value: string): Buffer {
  const body = ` ${key}=${value}\n`;
  let length = Buffer.byteLength(body) + 1;
  while (String(length).length + Buffer.byteLength(body) !== length) length++;
  return Buffer.from(`${length}${body}`, "utf8");
}

function headerFor(
  name: string,
  type: string,
  mode: number,
  size: number,
): Buffer {
  const header = Buffer.alloc(block);
  header.write(name, 0, 100, "utf8");
  writeOctal(header, 100, 8, mode);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, size);
  writeOctal(header, 136, 12, 0);
  header.write(type, 156, 1, "latin1");
  header.write("ustar\0" + "00", 257, 8, "latin1");
  header.fill(0x20, 148, 156);
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "latin1");
  return header;
}

function pad(size: number): Buffer {
  return Buffer.alloc((block - (size % block)) % block);
}

/** Build a deterministic pax/ustar archive (uid 0, mtime 0). */
export function buildTar(entries: readonly TarEntry[]): Buffer {
  const parts: Buffer[] = [];
  for (const entry of entries) {
    const name = entry.type === "directory" ? `${entry.path}/` : entry.path;
    if (Buffer.byteLength(name) > 99) {
      const record = paxRecord("path", name);
      parts.push(headerFor("pax", "x", 0o644, record.length), record);
      parts.push(pad(record.length));
    }
    const shortName = Buffer.byteLength(name) > 99 ? "long-name" : name;
    if (entry.type === "directory") {
      parts.push(headerFor(shortName, "5", entry.mode, 0));
    } else {
      parts.push(headerFor(shortName, "0", entry.mode, entry.content.length));
      parts.push(entry.content, pad(entry.content.length));
    }
  }
  parts.push(Buffer.alloc(block * 2));
  return Buffer.concat(parts);
}
