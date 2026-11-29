import { describe, expect, it } from 'vitest';
import {
  FrameCollector,
  MAX_CHUNKS,
  TransferSession,
  crc32,
  encodeDataFrame,
  encodeDataFrames,
  encodeMetadataBody,
  encodeMetadataFrame,
  parseFrame,
  safeName,
  sha256,
  toHex,
  trimName,
  type Frame,
} from '../src/protocol';

const hex = (s: string) => Uint8Array.from(s.split(/\s+/).filter(Boolean).map((b) => parseInt(b, 16)));
const REF_ID = 0x12345678;

async function metadataFor(bytes: Uint8Array, name: string) {
  return { fileSize: bytes.length, sha256: await sha256(bytes), name };
}

describe('crc32', () => {
  it('matches the CRC-32/ISO-HDLC check value', () => {
    expect(crc32(new TextEncoder().encode('123456789'))).toBe(0xcbf43926);
  });
});

describe('reference bytes', () => {
  it('encodes the plan metadata frame for a.txt', async () => {
    const meta = await metadataFor(new TextEncoder().encode('abc'), 'a.txt');
    expect(toHex(encodeMetadataFrame(REF_ID, meta))).toBe(
      '0100123456780000' +
        '2a00000003ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad' +
        '05612e747874' +
        '851550e3',
    );
  });

  it('encodes the plan data frame', () => {
    expect(toHex(encodeDataFrame(REF_ID, 0, new TextEncoder().encode('abc')))).toBe(
      '010112345678000003616263e566c6f8',
    );
  });

  it('parses the reference bytes back', () => {
    const meta = parseFrame(hex('01 00 12 34 56 78 00 00 2a 00 00 00 03 ba 78 16 bf 8f 01 cf ea 41 41 40 de 5d ae 22 23 b0 03 61 a3 96 17 7a 9c b4 10 ff 61 f2 00 15 ad 05 61 2e 74 78 74 85 15 50 e3'));
    expect(meta.ok).toBe(true);
    if (!meta.ok || meta.frame.kind !== 0) throw new Error('metadata');
    expect(meta.frame.transferId).toBe(REF_ID);
    expect(meta.frame.payload.fileSize).toBe(3);
    expect(meta.frame.payload.name).toBe('a.txt');
    expect(toHex(meta.frame.payload.sha256)).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
    const data = parseFrame(hex('01 01 12 34 56 78 00 00 03 61 62 63 e5 66 c6 f8'));
    expect(data.ok).toBe(true);
    if (!data.ok || data.frame.kind !== 1) throw new Error('data');
    expect(data.frame.index).toBe(0);
    expect(new TextDecoder().decode(data.frame.payload)).toBe('abc');
  });
});

describe('round trip', () => {
  for (const size of [0, 1, 63, 64, 65, 4096]) {
    it(`collects a ${size}-byte file`, async () => {
      const bytes = new Uint8Array(size);
      for (let i = 0; i < size; i++) bytes[i] = (i * 37 + 11) & 0xff;
      const meta = await metadataFor(bytes, 'file.bin');
      const collector = new FrameCollector();
      const metaResult = parseFrame(encodeMetadataFrame(1, meta));
      if (!metaResult.ok) throw new Error(metaResult.reason);
      const metaEvent = collector.accept(metaResult.frame);
      expect(size === 0 ? metaEvent.type : 'metadata').toBe(size === 0 ? 'complete' : 'metadata');
      const frames = encodeDataFrames(1, bytes).map((f) => parseFrame(f));
      let last: string = 'none';
      for (const frame of frames) {
        if (!frame.ok) throw new Error(frame.reason);
        last = collector.accept(frame.frame).type;
      }
      if (size === 0) {
        expect(collector.session?.complete).toBe(true);
        expect(collector.session?.expectedChunks).toBe(0);
        expect(collector.session?.assemble().length).toBe(0);
        expect(await collector.session!.matchesHash(new Uint8Array(0))).toBe(true);
      } else {
        expect(last).toBe('complete');
        const session = collector.session!;
        expect(session.complete).toBe(true);
        expect(session.receivedBytes).toBe(size);
        const assembled = session.assemble();
        expect(Array.from(assembled)).toEqual(Array.from(bytes));
        expect(await session.matchesHash(assembled)).toBe(true);
      }
    });
  }

  it('keeps the first copy of a chunk and ignores replays', () => {
    const session = new TransferSession(7, { fileSize: 128, sha256: new Uint8Array(32), name: 'x' });
    const a = new Uint8Array(64).fill(1);
    const b = new Uint8Array(64).fill(2);
    expect(session.addData(0, a)).toBe('accepted');
    expect(session.addData(0, b)).toBe('duplicate');
    expect(session.addData(1, new Uint8Array(64).fill(3))).toBe('accepted');
    expect(session.complete).toBe(true);
    expect(session.assemble()[0]).toBe(1);
    expect(session.addData(2, new Uint8Array(1))).toBe('rejected');
    expect(session.addData(0, new Uint8Array(63))).toBe('rejected');
  });

  it('rejects a short final chunk of the wrong length', () => {
    const session = new TransferSession(7, { fileSize: 65, sha256: new Uint8Array(32), name: 'x' });
    expect(session.addData(1, new Uint8Array(2))).toBe('rejected');
    expect(session.addData(1, new Uint8Array(1))).toBe('accepted');
  });
});

describe('rejections', () => {
  const valid = hex('01 01 12 34 56 78 00 00 03 61 62 63 e5 66 c6 f8');
  const corrupt = (offset: number) => {
    const copy = valid.slice();
    copy[offset] ^= 1;
    return copy;
  };

  it.each([
    ['version', corrupt(0)],
    ['crc', corrupt(1)],
    ['length', valid.slice(0, 15)],
    ['truncated', valid.slice(0, 8)],
  ])('rejects a bad %s', (reason, bytes) => {
    const result = parseFrame(bytes);
    expect(result).toEqual({ ok: false, reason });
  });

  it('rejects an unknown kind whose CRC is correct', () => {
    const bytes = encodeDataFrame(1, 0, new Uint8Array(3));
    bytes[1] = 2;
    new DataView(bytes.buffer).setUint32(bytes.length - 4, crc32(bytes.subarray(0, bytes.length - 4)));
    expect(parseFrame(bytes)).toEqual({ ok: false, reason: 'kind' });
  });

  it('rejects an over-long data payload', () => {
    const result = parseFrame(encodeDataFrame(1, 0, new Uint8Array(65)));
    expect(result).toEqual({ ok: false, reason: 'data length' });
  });

  it('rejects an out-of-range chunk index', () => {
    expect(parseFrame(encodeDataFrame(1, MAX_CHUNKS, new Uint8Array(1)))).toEqual({
      ok: false,
      reason: 'chunk index',
    });
  });

  it('rejects invalid UTF-8 in a name', async () => {
    const body = encodeMetadataBody({ fileSize: 1, sha256: new Uint8Array(32), name: 'ab' });
    body[37] = 0xff;
    const frame = new Uint8Array(9 + body.length + 4);
    frame[0] = 1;
    frame[1] = 0;
    frame[8] = body.length;
    frame.set(body, 9);
    const crc = crc32(frame.subarray(0, 9 + body.length));
    new DataView(frame.buffer).setUint32(9 + body.length, crc);
    expect(parseFrame(frame)).toEqual({ ok: false, reason: 'utf-8' });
  });

  it('rejects a name longer than 64 bytes', async () => {
    const meta = await metadataFor(new Uint8Array(1), 'x'.repeat(65));
    expect(() => encodeMetadataFrame(1, meta)).toThrow();
  });
});

describe('collector', () => {
  const frame = (over: Partial<{ id: number; kind: 0 | 1; index: number }>): Frame => {
    const id = over.id ?? 5;
    if (over.kind === 0) return { kind: 0, transferId: id, payload: { fileSize: 128, sha256: new Uint8Array(32), name: 'a' } };
    return { kind: 1, transferId: id, index: over.index ?? 0, payload: new Uint8Array(64) };
  };

  it('ignores data before metadata', () => {
    const collector = new FrameCollector();
    expect(collector.accept(frame({ kind: 1 })).type).toBe('ignored');
    expect(collector.session).toBeNull();
  });

  it('ignores foreign transfer IDs and conflicting metadata', () => {
    const collector = new FrameCollector();
    collector.accept(frame({ kind: 0 }));
    expect(collector.accept(frame({ kind: 0, id: 6 })).type).toBe('ignored');
    expect(collector.accept(frame({ kind: 1, id: 6 })).type).toBe('ignored');
    const conflict: Frame = {
      kind: 0,
      transferId: 5,
      payload: { fileSize: 64, sha256: new Uint8Array(32).fill(1), name: 'a' },
    };
    expect(collector.accept(conflict).type).toBe('conflict');
  });

  it('reports progress once per new chunk and clears on demand', () => {
    const collector = new FrameCollector();
    collector.accept(frame({ kind: 0 }));
    expect(collector.accept(frame({ kind: 1 }))).toMatchObject({ type: 'progress', receivedChunks: 1 });
    expect(collector.accept(frame({ kind: 1 })).type).toBe('ignored');
    collector.clear();
    expect(collector.session).toBeNull();
  });
});

describe('compressed payloads', () => {
  it('rejects a gzip stream larger than the declared file size', async () => {
    const raw = new Uint8Array(8 * 1024);
    const packed = new Uint8Array(
      await new Response(
        new Blob([raw]).stream().pipeThrough(new CompressionStream('gzip')),
      ).arrayBuffer(),
    );
    const session = new TransferSession(
      1,
      {
        fileSize: 4096,
        sha256: new Uint8Array(32),
        name: 'bomb.txt',
        compressed: true,
        encodedSize: packed.length,
      },
      2,
    );
    for (let i = 0; i < packed.length; i += 128) {
      session.addData(i / 128, packed.subarray(i, i + 128));
    }
    await expect(session.decode()).rejects.toThrow(/too large/);
    await expect(session.matchesHash(session.assemble())).rejects.toThrow(/too large/);
  });
});

describe('names', () => {
  it('trims at a complete character', () => {
    const name = 'é'.repeat(40); // 2 bytes each
    const trimmed = trimName(name);
    expect(new TextEncoder().encode(trimmed).length).toBeLessThanOrEqual(64);
    expect(trimmed).toBe('é'.repeat(32));
  });

  it('strips paths and control characters and never returns empty', () => {
    expect(safeName('../../etc/passwd')).toBe('passwd');
    expect(safeName('C:\\win\\a\u0000b.txt')).toBe('ab.txt');
    expect(safeName('...')).toBe('...');
    expect(safeName('')).toBe('screech-file');
    expect(safeName('////')).toBe('screech-file');
  });
});
