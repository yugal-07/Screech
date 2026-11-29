// Wire protocol. Frame body = 9-byte header + payload + CRC-32 (big-endian).
// v1 keeps its original byte layout; v2 allows 128-byte chunks and compression.

export const VERSION = 1;
export const VERSION_2 = 2;
export const MAX_FILE_SIZE = 4096;
export const MAX_FILE_NAME = 64;
export const CHUNK_SIZE = 64;
export const CHUNK_SIZE_V2 = 128;
export const MAX_CHUNKS = MAX_FILE_SIZE / CHUNK_SIZE;
export const MAX_CHUNKS_V2 = MAX_FILE_SIZE / CHUNK_SIZE_V2;
export const METADATA_LENGTH = 37; // fileSize + sha256 + nameLength
export const METADATA_LENGTH_V2 = 40; // + compressed flag + encoded size
export const HEADER_SIZE = 9;
export const CRC_SIZE = 4;

export type Metadata = {
  fileSize: number;
  sha256: Uint8Array;
  name: string;
  compressed?: boolean;
  encodedSize?: number;
};

export type Frame =
  | { kind: 0; transferId: number; payload: Metadata; version?: 1 | 2 }
  | { kind: 1; transferId: number; index: number; payload: Uint8Array; version?: 1 | 2 };

export type ParseResult = { ok: true; frame: Frame } | { ok: false; reason: string };

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

const chunkSizeFor = (version: number) => (version === VERSION_2 ? CHUNK_SIZE_V2 : CHUNK_SIZE);
const maxChunksFor = (version: number) => (version === VERSION_2 ? MAX_CHUNKS_V2 : MAX_CHUNKS);

function chunkCount(fileSize: number, version: number = VERSION): number {
  return Math.ceil(fileSize / chunkSizeFor(version));
}

export function chunkLength(fileSize: number, index: number, version: number = VERSION): number {
  const size = chunkSizeFor(version);
  return Math.min(size, fileSize - size * index);
}

/** Truncate a name to at most 64 UTF-8 bytes without splitting a character. */
export function trimName(name: string): string {
  const encoder = new TextEncoder();
  let out = '';
  let bytes = 0;
  for (const ch of name) {
    const size = encoder.encode(ch).length;
    if (bytes + size > MAX_FILE_NAME) break;
    out += ch;
    bytes += size;
  }
  return out;
}

/** Safe basename: no path separators or control characters; never empty. */
export function safeName(name: string): string {
  const base = trimName(name.split(/[/\\]/).pop() ?? '');
  // eslint-disable-next-line no-control-regex
  const clean = base.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return clean.length > 0 ? clean : 'screech-file';
}

export function encodeMetadataBody(meta: Metadata, version: number = VERSION): Uint8Array {
  const nameBytes = new TextEncoder().encode(meta.name);
  if (nameBytes.length < 1 || nameBytes.length > MAX_FILE_NAME) throw new Error('bad name');
  if (meta.sha256.length !== 32) throw new Error('bad hash');
  if (meta.fileSize > MAX_FILE_SIZE) throw new Error('file too large');
  const prefix = version === VERSION_2 ? METADATA_LENGTH_V2 : METADATA_LENGTH;
  const body = new Uint8Array(prefix + nameBytes.length);
  const view = new DataView(body.buffer);
  view.setUint32(0, meta.fileSize);
  body.set(meta.sha256, 4);
  body[36] = nameBytes.length;
  if (version === VERSION_2) {
    body[37] = meta.compressed ? 1 : 0;
    view.setUint16(38, meta.encodedSize ?? meta.fileSize);
  }
  body.set(nameBytes, prefix);
  return body;
}

function frameBody(
  kind: 0 | 1,
  transferId: number,
  index: number,
  payload: Uint8Array,
  version: number = VERSION,
): Uint8Array {
  const body = new Uint8Array(HEADER_SIZE + payload.length + CRC_SIZE);
  const view = new DataView(body.buffer);
  body[0] = version;
  body[1] = kind;
  view.setUint32(2, transferId >>> 0);
  view.setUint16(6, index);
  body[8] = payload.length;
  body.set(payload, HEADER_SIZE);
  view.setUint32(HEADER_SIZE + payload.length, crc32(body.subarray(0, HEADER_SIZE + payload.length)));
  return body;
}

/** A metadata frame payload. */
export function encodeMetadataFrame(transferId: number, meta: Metadata, version: number = VERSION): Uint8Array {
  return frameBody(0, transferId, 0, encodeMetadataBody(meta, version), version);
}

export function encodeDataFrame(
  transferId: number,
  index: number,
  bytes: Uint8Array,
  version: number = VERSION,
): Uint8Array {
  return frameBody(1, transferId, index, bytes, version);
}

/** Split a validated file body into data frames, ascending chunk order. */
export function encodeDataFrames(
  transferId: number,
  bytes: Uint8Array,
  version: number = VERSION,
): Uint8Array[] {
  const size = chunkSizeFor(version);
  const frames: Uint8Array[] = [];
  for (let i = 0; i < chunkCount(bytes.length, version); i++) {
    frames.push(encodeDataFrame(transferId, i, bytes.subarray(i * size, (i + 1) * size), version));
  }
  return frames;
}

export function parseFrame(bytes: Uint8Array): ParseResult {
  if (bytes.length < HEADER_SIZE + CRC_SIZE) return { ok: false, reason: 'truncated' };
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = bytes[0];
  if (version !== VERSION && version !== VERSION_2) return { ok: false, reason: 'version' };
  const kind = bytes[1];
  if (kind !== 0 && kind !== 1) return { ok: false, reason: 'kind' };
  const transferId = view.getUint32(2);
  const index = view.getUint16(6);
  const length = bytes[8];
  const expected = HEADER_SIZE + length + CRC_SIZE;
  if (bytes.length !== expected) return { ok: false, reason: 'length' };
  if (view.getUint32(HEADER_SIZE + length) !== crc32(bytes.subarray(0, HEADER_SIZE + length))) {
    return { ok: false, reason: 'crc' };
  }
  const payload = bytes.subarray(HEADER_SIZE, HEADER_SIZE + length);

  if (kind === 0) {
    const prefix = version === VERSION_2 ? METADATA_LENGTH_V2 : METADATA_LENGTH;
    if (length < prefix + 1 || length > prefix + MAX_FILE_NAME) {
      return { ok: false, reason: 'metadata length' };
    }
    const fileSize = view.getUint32(HEADER_SIZE);
    if (fileSize > MAX_FILE_SIZE) return { ok: false, reason: 'file size' };
    const nameLength = payload[36];
    if (nameLength < 1 || nameLength > MAX_FILE_NAME) return { ok: false, reason: 'name length' };
    if (length !== prefix + nameLength) return { ok: false, reason: 'name length' };
    let name: string;
    try {
      name = new TextDecoder('utf-8', { fatal: true }).decode(payload.subarray(prefix));
    } catch {
      return { ok: false, reason: 'utf-8' };
    }
    const meta: Metadata = {
      fileSize,
      sha256: payload.slice(4, 36),
      name: safeName(name),
      compressed: version === VERSION_2 && payload[37] === 1,
      encodedSize: version === VERSION_2 ? view.getUint16(HEADER_SIZE + 38) : undefined,
    };
    return { ok: true, frame: { kind: 0, transferId, payload: meta, version } };
  }

  if (length < 1 || length > chunkSizeFor(version)) return { ok: false, reason: 'data length' };
  if (index >= maxChunksFor(version)) return { ok: false, reason: 'chunk index' };
  return { ok: true, frame: { kind: 1, transferId, index, payload: payload.slice(), version } };
}

export async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
  const copy = new Uint8Array(bytes.length);
  copy.set(bytes);
  return new Uint8Array(await crypto.subtle.digest('SHA-256', copy));
}

export function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Reassembles one transfer's chunks, keeping the first frame at each index. */
export class TransferSession {
  readonly transferId: number;
  readonly metadata: Metadata;
  readonly version: number;
  private readonly chunks = new Map<number, Uint8Array>();

  constructor(transferId: number, metadata: Metadata, version: number = VERSION) {
    this.transferId = transferId;
    this.metadata = metadata;
    this.version = version;
  }

  get encodedSize(): number {
    return this.metadata.encodedSize ?? this.metadata.fileSize;
  }

  get expectedChunks(): number {
    return chunkCount(this.encodedSize, this.version);
  }

  get receivedChunks(): number {
    return this.chunks.size;
  }

  get receivedBytes(): number {
    let total = 0;
    for (const chunk of this.chunks.values()) total += chunk.length;
    return total;
  }

  get complete(): boolean {
    return this.chunks.size === this.expectedChunks;
  }

  addData(index: number, payload: Uint8Array): 'accepted' | 'duplicate' | 'rejected' {
    if (index >= this.expectedChunks) return 'rejected';
    if (payload.length !== chunkLength(this.encodedSize, index, this.version)) return 'rejected';
    if (this.chunks.has(index)) return 'duplicate';
    this.chunks.set(index, payload);
    return 'accepted';
  }

  /** Encoded bytes assembled so far; only complete once `complete` is true. */
  assemble(): Uint8Array {
    const file = new Uint8Array(this.receivedBytes);
    for (const [index, chunk] of this.chunks) {
      file.set(chunk, index * chunkSizeFor(this.version));
    }
    return file;
  }

  /** Original file bytes, inflating v2 payloads when needed. */
  async decode(encoded: Uint8Array = this.assemble()): Promise<Uint8Array> {
    if (!this.metadata.compressed) return encoded;
    const stream = new Blob([encoded as BlobPart]).stream().pipeThrough(new DecompressionStream('gzip'));
    const reader = stream.getReader();
    const out = new Uint8Array(this.metadata.fileSize);
    let written = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (written + value.length > out.length) throw new Error('decompressed file is too large');
        out.set(value, written);
        written += value.length;
      }
    } catch (error) {
      await reader.cancel().catch(() => {});
      throw error;
    } finally {
      reader.releaseLock();
    }
    return out.subarray(0, written);
  }

  async matchesHash(bytes: Uint8Array): Promise<boolean> {
    const original = await this.decode(bytes);
    const hash = await sha256(original);
    return toHex(hash) === toHex(this.metadata.sha256);
  }
}

export type CollectEvent =
  | { type: 'ignored' }
  | { type: 'metadata' }
  | { type: 'progress'; receivedChunks: number; expectedChunks: number; receivedBytes: number }
  | { type: 'complete'; receivedChunks: number; expectedChunks: number; receivedBytes: number }
  | { type: 'conflict' };

/** Binds frames to one session: first valid metadata wins until cleared. */
export class FrameCollector {
  session: TransferSession | null = null;

  accept(frame: Frame): CollectEvent {
    if (!this.session) {
      if (frame.kind !== 0) return { type: 'ignored' };
      this.session = new TransferSession(frame.transferId, frame.payload, frame.version ?? VERSION);
      if (this.session.complete) return completeEvent(this.session);
      return { type: 'metadata' };
    }
    const session = this.session;
    if (frame.transferId !== session.transferId) return { type: 'ignored' };
    if (frame.kind === 0) {
      return frame.payload.fileSize === session.metadata.fileSize &&
        toHex(frame.payload.sha256) === toHex(session.metadata.sha256)
        ? { type: 'ignored' }
        : { type: 'conflict' };
    }
    const result = session.addData(frame.index, frame.payload);
    if (result !== 'accepted') return { type: 'ignored' };
    if (session.complete) return completeEvent(session);
    return {
      type: 'progress',
      receivedChunks: session.receivedChunks,
      expectedChunks: session.expectedChunks,
      receivedBytes: session.receivedBytes,
    };
  }

  clear(): void {
    this.session = null;
  }
}

function completeEvent(session: TransferSession): CollectEvent {
  return {
    type: 'complete',
    receivedChunks: session.receivedChunks,
    expectedChunks: session.expectedChunks,
    receivedBytes: session.receivedBytes,
  };
}
