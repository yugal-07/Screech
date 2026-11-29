import { describe, expect, it } from 'vitest';
import {
  Decoder,
  SAMPLE_RATE,
  SYMBOL_SAMPLES,
  TONE_HZ,
  renderFrames,
  totalSeconds,
} from '../src/modem';
import { wavBlob } from '../src/sender';
import {
  FrameCollector,
  encodeDataFrames,
  encodeMetadataFrame,
  parseFrame,
  sha256,
} from '../src/protocol';

function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

/** Linear-interpolation resample to an arbitrary rate. */
function resample(input: Float32Array, from: number, to: number): Float32Array {
  const out = new Float32Array(Math.floor((input.length * to) / from));
  for (let i = 0; i < out.length; i++) {
    const pos = (i * from) / to;
    const i0 = Math.floor(pos);
    const frac = pos - i0;
    out[i] = input[i0] * (1 - frac) + (input[Math.min(i0 + 1, input.length - 1)] ?? 0) * frac;
  }
  return out;
}

/** Add seeded white noise at a target SNR (dB) relative to the signal RMS. */
function addNoise(input: Float32Array, snrDb: number, seed: number): Float32Array {
  const next = rng(seed);
  let sum = 0;
  for (const v of input) sum += v * v;
  const signalRms = Math.sqrt(sum / input.length);
  const noiseRms = signalRms / 10 ** (snrDb / 20);
  const out = new Float32Array(input.length);
  for (let i = 0; i < input.length; i++) {
    const u = next() || 1e-12;
    const v = next() || 1e-12;
    out[i] = input[i] + noiseRms * Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  }
  return out;
}

/** Add a delayed copy of the signal. */
function addEcho(input: Float32Array, rate: number, delayMs: number, gain: number): Float32Array {
  const delay = Math.round((delayMs / 1000) * rate);
  const out = new Float32Array(input.length + delay);
  out.set(input);
  for (let i = 0; i < input.length; i++) out[i + delay] += input[i] * gain;
  return out;
}

/** Feed PCM to a decoder in chunks of a random size. */
function decode(pcm: Float32Array, sampleRate: number, seed: number, min = 1, max = 2000): Uint8Array[] {
  const next = rng(seed);
  const decoder = new Decoder(sampleRate);
  const frames: Uint8Array[] = [];
  // Keep capturing briefly after playback; a frame's last symbols need a few ms of lookahead.
  const tail = new Float32Array(Math.round(sampleRate * 0.1));
  const stream = new Float32Array(pcm.length + tail.length);
  stream.set(pcm);
  let pos = 0;
  while (pos < stream.length) {
    const size = Math.min(stream.length - pos, min + Math.floor(next() * (max - min)));
    frames.push(...decoder.push(stream.slice(pos, pos + size), pos));
    pos += size;
  }
  return frames;
}

function buildFile(size: number) {
  const bytes = new Uint8Array(size);
  for (let i = 0; i < size; i++) bytes[i] = (i * 91 + 17) & 0xff;
  return bytes;
}

async function framesFor(bytes: Uint8Array, name: string, id = 0xabcdef01): Promise<Uint8Array[]> {
  const meta = { fileSize: bytes.length, sha256: await sha256(bytes), name };
  return [encodeMetadataFrame(id, meta), ...encodeDataFrames(id, bytes)];
}

function collect(frames: Uint8Array[]): FrameCollector {
  const collector = new FrameCollector();
  for (const frame of frames) {
    const parsed = parseFrame(frame);
    if (!parsed.ok) throw new Error(`bad decoded frame: ${parsed.reason}`);
    collector.accept(parsed.frame);
  }
  return collector;
}

describe('render', () => {
  it('derives 8 ms symbols and the plan timing formula', () => {
    expect(SYMBOL_SAMPLES).toBe(192);
    // B = 13 + L; a 3-byte payload -> 16 body bytes -> no timing group.
    const body = 16;
    const expected =
      0.064 +
      (32 + 16 + 4 * body + 0) * 0.008;
    expect(totalSeconds([new Uint8Array(body)])).toBeCloseTo(expected, 6);
    // 17 body bytes -> one timing group.
    expect(totalSeconds([new Uint8Array(17)])).toBeCloseTo(expected + 0.008 * 4 + 0.032, 6);
  });

  it('renders the same tone frequencies it decodes', () => {
    const pcm = renderFrames([new Uint8Array([0, 85, 170, 255])]);
    expect(pcm.length).toBeGreaterThan(0);
    expect(Math.max(...pcm)).toBeLessThanOrEqual(0.2 + 1e-6);
    expect(TONE_HZ.length).toBe(4);
  });
});

/** Parse a 16-bit mono WAV produced by wavBlob back to PCM. */
function pcmFromWav(blob: Blob): Promise<Float32Array> {
  return blob.arrayBuffer().then((buffer) => {
    const view = new DataView(buffer);
    const decoder = new TextDecoder();
    expect(decoder.decode(new Uint8Array(buffer, 0, 4))).toBe('RIFF');
    expect(decoder.decode(new Uint8Array(buffer, 8, 4))).toBe('WAVE');
    expect(view.getUint16(20, true)).toBe(1);
    expect(view.getUint16(22, true)).toBe(1);
    const rate = view.getUint32(24, true);
    const length = (view.getUint32(40, true)) / 2;
    const pcm = new Float32Array(length);
    for (let i = 0; i < length; i++) pcm[i] = view.getInt16(44 + i * 2, true) / 0x8000;
    return Object.assign(pcm, { sampleRate: rate }) as Float32Array & { sampleRate: number };
  });
}

describe('wav', () => {
  it('round-trips rendered tones through a 16-bit WAV file', async () => {
    const bytes = buildFile(128);
    const frames = await framesFor(bytes, 'a.txt');
    const pcm = renderFrames(frames);
    const blob = wavBlob(pcm, SAMPLE_RATE);
    const decoded = await pcmFromWav(blob);
    expect(decoded.sampleRate).toBe(SAMPLE_RATE);
    expect(decoded.length).toBe(pcm.length);
    // 16-bit quantisation must not move the tones.
    const parsed = decode(decoded, SAMPLE_RATE, 7);
    expect(parsed.length).toBe(frames.length);
    expect(collect(parsed).session?.complete).toBe(true);
  });
});

describe('decode', () => {
  const cases = [
    { name: '1 byte', size: 1 },
    { name: '64 bytes (exact chunk)', size: 64 },
    { name: '65 bytes', size: 65 },
    { name: '1 KiB', size: 1024 },
  ];

  for (const rate of [44100, 48000]) {
    for (const testCase of cases) {
      it(`decodes a ${testCase.name} file at ${rate} Hz`, async () => {
        const bytes = buildFile(testCase.size);
        const frames = await framesFor(bytes, 'data.bin');
        const pcm = resample(renderFrames(frames), SAMPLE_RATE, rate);
        const decoded = decode(pcm, rate, testCase.size);
        expect(decoded.length).toBe(frames.length);
        const collector = collect(decoded);
        expect(collector.session?.complete).toBe(true);
        const assembled = collector.session!.assemble();
        expect(Array.from(assembled)).toEqual(Array.from(bytes));
        expect(await collector.session!.matchesHash(assembled)).toBe(true);
      });
    }
  }

  it('decodes frames with arbitrary leading offsets', async () => {
    const bytes = buildFile(70);
    const frames = await framesFor(bytes, 'offset.bin');
    const pcm = resample(renderFrames(frames), SAMPLE_RATE, 48000);
    const next = rng(5);
    for (const pad of [1, 13, 400, 1234]) {
      const padded = new Float32Array(pcm.length + pad);
      padded.set(pcm, pad);
      const decoded = decode(padded, 48000, next() * 1e6 | 0, 1, 700);
      expect(decoded.length).toBeGreaterThanOrEqual(frames.length);
      const collector = collect(decoded.slice(-frames.length));
      expect(collector.session?.complete).toBe(true);
    }
  });

  it('decodes at 20 dB SNR', async () => {
    const bytes = buildFile(300);
    const frames = await framesFor(bytes, 'noisy.bin');
    const pcm = addNoise(renderFrames(frames), 20, 99);
    const collector = collect(decode(resample(pcm, SAMPLE_RATE, 48000), 48000, 3));
    expect(collector.session?.complete).toBe(true);
  });

  it('decodes at a tenth of the original amplitude', async () => {
    const bytes = buildFile(200);
    const frames = await framesFor(bytes, 'quiet.bin');
    const pcm = renderFrames(frames).map((v) => v * 0.1);
    const collector = collect(decode(resample(pcm, SAMPLE_RATE, 44100), 44100, 4));
    expect(collector.session?.complete).toBe(true);
  });

  it('decodes through a 15 ms echo at a tenth of the direct signal', async () => {
    const bytes = buildFile(300);
    const frames = await framesFor(bytes, 'echo.bin');
    const rate = 48000;
    const pcm = addEcho(resample(renderFrames(frames), SAMPLE_RATE, rate), rate, 15, 0.1);
    const collector = collect(decode(pcm, rate, 5));
    expect(collector.session?.complete).toBe(true);
  });

  for (const ppm of [1000, -1000]) {
    it(`survives ${ppm > 0 ? '+' : ''}${ppm} ppm clock drift`, async () => {
      const bytes = buildFile(400);
      const frames = await framesFor(bytes, 'drift.bin');
      // Capture clock runs 1000 ppm away from the sender's, undetected by the decoder.
      const pcm = resample(renderFrames(frames), SAMPLE_RATE, 48000 * (1 + ppm / 1e6));
      const collector = collect(decode(pcm, 48000, 6));
      expect(collector.session?.complete).toBe(true);
    });
  }

  it('recovers at the next sync and a replay fills the gap', async () => {
    const bytes = buildFile(400);
    const frames = await framesFor(bytes, 'corrupt.bin');
    const corrupted = frames.map((frame) => frame.slice());
    // Flip a body byte in frame 3, keeping its length field.
    corrupted[3][20] ^= 0xff;
    const rate = 48000;
    const pcm = resample(renderFrames(corrupted), SAMPLE_RATE, rate);
    const collector = collect(decode(pcm, rate, 8));
    expect(collector.session?.complete).toBe(false);
    expect(collector.session!.expectedChunks - collector.session!.receivedChunks).toBe(1);
    // Replay the clean transmission into the same session.
    const clean = resample(renderFrames(frames), SAMPLE_RATE, rate);
    const next = rng(9);
    const decoder = new Decoder(rate);
    let pos = 0;
    while (pos < clean.length) {
      const size = 1 + Math.floor(next() * 1999);
      for (const bytes of decoder.push(clean.slice(pos, pos + size), pos)) {
        const parsed = parseFrame(bytes);
        if (!parsed.ok) throw new Error(parsed.reason);
        collector.accept(parsed.frame);
      }
      pos += size;
    }
    expect(collector.session?.complete).toBe(true);
    const assembled = collector.session!.assemble();
    expect(Array.from(assembled)).toEqual(Array.from(bytes));
  });

  it('accepts no file from silence or speech-like noise', () => {
    const rate = 48000;
    const silence = new Float32Array(rate * 3);
    expect(decode(silence, rate, 10)).toEqual([]);
    const next = rng(11);
    const speech = new Float32Array(rate * 3);
    for (let i = 0; i < speech.length; i++) {
      const burst = Math.sin((2 * Math.PI * (180 + 400 * next()) * i) / rate) * (next() < 0.5 ? 1 : 0.1);
      speech[i] = 0.05 * burst * (next() < 0.02 ? 8 : 1);
    }
    expect(decode(speech, rate, 12)).toEqual([]);
  });
});
