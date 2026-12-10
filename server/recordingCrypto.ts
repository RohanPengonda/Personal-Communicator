import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { open, readdir, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Request, Response } from 'express';
import { deriveRecordingKey, getDataKey } from './dataKey.ts';

// Recording files are stored as a small header followed by independently
// encrypted chunks. Independent chunks let playback seek without decrypting
// the whole file, and per-chunk GCM tags detect tampering.
const MAGIC = Buffer.from('PAIC1', 'ascii');
const VERSION = 1;
const HEADER_SIZE = 32;
const CHUNK_SIZE = 256 * 1024;
const TAG_SIZE = 16;

interface RecordingHeader {
  chunkSize: number;
  plainSize: number;
  baseNonce: Buffer;
}

let cachedKey: Buffer | null = null;

function recordingKey(): Buffer {
  if (!cachedKey) cachedKey = deriveRecordingKey(getDataKey());
  return cachedKey;
}

function chunkNonce(baseNonce: Buffer, index: number): Buffer {
  const nonce = Buffer.from(baseNonce);
  nonce.writeUInt32BE(index >>> 0, baseNonce.length - 4);
  return nonce;
}

function buildHeader(plainSize: number, baseNonce: Buffer): Buffer {
  const header = Buffer.alloc(HEADER_SIZE);
  MAGIC.copy(header, 0);
  header.writeUInt8(VERSION, 5);
  header.writeUInt32BE(CHUNK_SIZE, 8);
  header.writeBigUInt64BE(BigInt(plainSize), 12);
  baseNonce.copy(header, 20);
  return header;
}

function encryptChunk(block: Buffer, index: number, baseNonce: Buffer): Buffer {
  const cipher = createCipheriv('aes-256-gcm', recordingKey(), chunkNonce(baseNonce, index));
  const body = Buffer.concat([cipher.update(block), cipher.final()]);
  return Buffer.concat([body, cipher.getAuthTag()]);
}

export function createRecordingEncryptor(): Transform {
  const baseNonce = randomBytes(12);
  let pending = Buffer.alloc(0);
  let index = 0;
  let headerSent = false;

  const takeHeader = () => {
    if (headerSent) return null;
    headerSent = true;
    // The exact plaintext length is not known while streaming; the upload
    // route patches bytes 12-19 after the pipeline finishes.
    return buildHeader(0, baseNonce);
  };

  return new Transform({
    transform(chunk, _encoding, callback) {
      pending = pending.length > 0 ? Buffer.concat([pending, chunk]) : chunk;
      const output: Buffer[] = [];
      while (pending.length >= CHUNK_SIZE) {
        const header = takeHeader();
        if (header) output.push(header);
        output.push(encryptChunk(pending.subarray(0, CHUNK_SIZE), index++, baseNonce));
        pending = pending.subarray(CHUNK_SIZE);
      }
      callback(null, output.length > 0 ? Buffer.concat(output) : undefined);
    },
    flush(callback) {
      const output: Buffer[] = [];
      const header = takeHeader();
      if (header) output.push(header);
      if (pending.length > 0) output.push(encryptChunk(pending, index++, baseNonce));
      pending = Buffer.alloc(0);
      callback(null, output.length > 0 ? Buffer.concat(output) : undefined);
    }
  });
}

export async function finalizeEncryptedRecording(file: string, plainSize: number): Promise<void> {
  const handle = await open(file, 'r+');
  try {
    const size = Buffer.alloc(8);
    size.writeBigUInt64BE(BigInt(plainSize), 0);
    await handle.write(size, 0, 8, 12);
  } finally {
    await handle.close();
  }
}

async function readHeader(handle: Awaited<ReturnType<typeof open>>): Promise<RecordingHeader | null> {
  const buffer = Buffer.alloc(HEADER_SIZE);
  const { bytesRead } = await handle.read(buffer, 0, HEADER_SIZE, 0);
  if (bytesRead < HEADER_SIZE) return null;
  if (!buffer.subarray(0, MAGIC.length).equals(MAGIC)) return null;
  if (buffer.readUInt8(5) !== VERSION) return null;

  const chunkSize = buffer.readUInt32BE(8);
  const plainSizeBig = buffer.readBigUInt64BE(12);
  if (!Number.isSafeInteger(Number(plainSizeBig)) || chunkSize === 0 || chunkSize > 16 * 1024 * 1024) {
    throw new Error('Encrypted recording header is invalid.');
  }
  return {
    chunkSize,
    plainSize: Number(plainSizeBig),
    baseNonce: Buffer.from(buffer.subarray(20, 32))
  };
}

async function isEncryptedFile(file: string): Promise<boolean> {
  const handle = await open(file, 'r');
  try {
    const buffer = Buffer.alloc(MAGIC.length);
    const { bytesRead } = await handle.read(buffer, 0, MAGIC.length, 0);
    return bytesRead === MAGIC.length && buffer.equals(MAGIC);
  } finally {
    await handle.close();
  }
}

function chunkFileOffset(header: RecordingHeader, index: number): number {
  return HEADER_SIZE + index * (header.chunkSize + TAG_SIZE);
}

async function readDecryptedChunk(
  handle: Awaited<ReturnType<typeof open>>,
  header: RecordingHeader,
  index: number
): Promise<Buffer> {
  const plainLength = Math.min(header.chunkSize, header.plainSize - index * header.chunkSize);
  if (plainLength <= 0) return Buffer.alloc(0);

  const buffer = Buffer.alloc(plainLength + TAG_SIZE);
  const { bytesRead } = await handle.read(buffer, 0, buffer.length, chunkFileOffset(header, index));
  if (bytesRead !== buffer.length) throw new Error('Encrypted recording is truncated.');

  const decipher = createDecipheriv('aes-256-gcm', recordingKey(), chunkNonce(header.baseNonce, index));
  decipher.setAuthTag(buffer.subarray(plainLength));
  return Buffer.concat([decipher.update(buffer.subarray(0, plainLength)), decipher.final()]);
}

async function* decryptedChunks(
  handle: Awaited<ReturnType<typeof open>>,
  header: RecordingHeader,
  start: number,
  end: number
): AsyncGenerator<Buffer> {
  const first = Math.floor(start / header.chunkSize);
  const last = Math.floor(end / header.chunkSize);
  for (let index = first; index <= last; index += 1) {
    const plain = await readDecryptedChunk(handle, header, index);
    if (plain.length === 0) continue;
    const base = index * header.chunkSize;
    const from = Math.max(start, base) - base;
    const to = Math.min(end, base + plain.length - 1) - base;
    yield plain.subarray(from, to + 1);
  }
}

interface ByteRange { start: number; end: number }

function parseByteRange(value: string | undefined, size: number): ByteRange | null | 'invalid' {
  if (!value) return null;
  if (!/^bytes=/i.test(value)) return 'invalid';
  // Only a single range is supported; that is what browsers ask for.
  const spec = value.slice(6).split(',')[0].trim();
  const match = /^(\d*)-(\d*)$/.exec(spec);
  if (!match || (match[1] === '' && match[2] === '')) return 'invalid';
  if (size <= 0) return 'invalid';

  if (match[1] === '') {
    const suffix = Number(match[2]);
    if (!Number.isFinite(suffix) || suffix <= 0) return 'invalid';
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }

  const start = Number(match[1]);
  if (!Number.isFinite(start) || start >= size) return 'invalid';
  const requestedEnd = match[2] === '' ? size - 1 : Number(match[2]);
  if (!Number.isFinite(requestedEnd) || requestedEnd < start) return 'invalid';
  return { start, end: Math.min(requestedEnd, size - 1) };
}

function contentTypeFor(file: string): string {
  return path.extname(file).toLowerCase() === '.mp4' ? 'video/mp4' : 'video/webm';
}

async function sendPlainRecording(
  res: Response,
  file: string,
  download: boolean,
  downloadName: string
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    if (download) {
      res.download(file, downloadName, { cacheControl: false }, (error) => {
        if (error) reject(error);
        else resolve();
      });
      return;
    }
    res.sendFile(file, { cacheControl: false, headers: { 'Content-Type': contentTypeFor(file) } }, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

async function sendEncryptedRecording(
  req: Request,
  res: Response,
  file: string,
  download: boolean,
  downloadName: string
): Promise<boolean> {
  const handle = await open(file, 'r');
  try {
    const header = await readHeader(handle);
    if (!header) return false;

    const size = header.plainSize;
    const range = parseByteRange(req.headers.range, size);
    if (range === 'invalid') {
      res.status(416).setHeader('Content-Range', `bytes */${size}`);
      res.end();
      return true;
    }

    const start = range ? range.start : 0;
    const end = range ? range.end : size - 1;
    const length = size === 0 ? 0 : end - start + 1;

    res.status(range ? 206 : 200);
    res.setHeader('Content-Type', contentTypeFor(file));
    res.setHeader('Content-Length', String(length));
    res.setHeader('Accept-Ranges', 'bytes');
    if (range) res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
    if (download) {
      res.setHeader('Content-Disposition', `attachment; filename="${downloadName}"`);
    }
    if (req.method === 'HEAD' || length === 0) {
      res.end();
      return true;
    }

    await pipeline(Readable.from(decryptedChunks(handle, header, start, end)), res);
    return true;
  } finally {
    await handle.close().catch(() => {});
  }
}

export async function sendRecordingResponse(
  req: Request,
  res: Response,
  file: string,
  options: { download: boolean; downloadName?: string }
): Promise<void> {
  const downloadName = options.downloadName || path.basename(file);
  const encrypted = await isEncryptedFile(file);
  if (!encrypted) {
    await sendPlainRecording(res, file, options.download, downloadName);
    return;
  }
  const handled = await sendEncryptedRecording(req, res, file, options.download, downloadName);
  if (!handled) throw new Error('Recording header could not be read.');
}

// Existing installations have plaintext recordings. Encrypt them in place once
// at startup so old sessions are protected too, not just new uploads.
export async function encryptLegacyRecordings(directory: string): Promise<number> {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return 0;
  }

  let encryptedCount = 0;
  for (const entry of entries) {
    if (!entry.isFile() || !/\.(webm|mp4)$/i.test(entry.name)) continue;
    const file = path.join(directory, entry.name);
    const temp = `${file}.${randomBytes(6).toString('hex')}.enc-tmp`;
    try {
      if (await isEncryptedFile(file)) continue;
      const info = await stat(file);
      if (info.size === 0) continue;
      await pipeline(createReadStream(file), createRecordingEncryptor(), createWriteStream(temp, { flags: 'wx' }));
      await finalizeEncryptedRecording(temp, info.size);
      await rename(temp, file);
      encryptedCount += 1;
    } catch (error) {
      await rm(temp, { force: true }).catch(() => {});
      console.warn(`Could not encrypt existing recording ${entry.name}:`, error);
    }
  }
  return encryptedCount;
}
