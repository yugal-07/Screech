import { describe, expect, it } from 'vitest';
import {
  Decoder,
  SAMPLE_RATE,
  V1_PROFILE,
  V2_PROFILE,
  renderFrames,
  totalSeconds,
} from '../src/modem';
import { prepareFile } from '../src/sender';
import {
  FrameCollector,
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

function addNoise(input: Float32Array, snrDb: number, seed: number): Float32Array {
  const next = rng(seed);
  let sum = 0;
  for (const v of input) sum += v * v;
  const noiseRms = Math.sqrt(sum / input.length) / 10 ** (snrDb / 20);
  const out = new Float32Array(input.length);
  for (let i = 0; i < input.length; i++) {
    const u = next() || 1e-12;
    const v = next() || 1e-12;
    out[i] = input[i] + noiseRms * Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  }
  return out;
}

function addEcho(input: Float32Array, rate: number, delayMs: number, gain: number): Float32Array {
  const delay = Math.round((delayMs / 1000) * rate);
  const out = new Float32Array(input.length + delay);
  out.set(input);
  for (let i = 0; i < input.length; i++) out[i + delay] += input[i] * gain;
  return out;
}

function buildFile(size: number, compressed = false): Uint8Array {
  const bytes = new Uint8Array(size);
  const next = rng(compressed ? 2 : 99);
  for (let i = 0; i < size; i++) {
    bytes[i] = compressed ? 97 + (i % 5) : Math.floor(next() * 256);
  }
  return bytes;
}

function decode(pcm: Float32Array, sampleRate: number): Uint8Array[] {
  const decoder = new Decoder(sampleRate, V2_PROFILE);
  const frames: Uint8Array[] = [];
  const tail = new Float32Array(Math.round(sampleRate * 0.05));
  const stream = new Float32Array(pcm.length + tail.length);
  stream.set(pcm);
  const next = rng(21);
  let pos = 0;
  while (pos < stream.length) {
    const size = Math.min(stream.length - pos, 1 + Math.floor(next() * 2000));
    frames.push(...decoder.push(stream.slice(pos, pos + size), pos));
    pos += size;
  }
  for (const frame of decoder.flush()) frames.push(frame);
  return frames;
}

async function collect(pcm: Float32Array, sampleRate: number, expected: Uint8Array) {
  const collector = new FrameCollector();
  for (const bytes of decode(pcm, sampleRate)) {
    const parsed = parseFrame(bytes);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      const event = collector.accept(parsed.frame);
      expect(event.type).not.toBe('conflict');
    }
  }
  expect(collector.session?.complete).toBe(true);
  const file = await collector.session!.decode();
  expect(Array.from(file)).toEqual(Array.from(expected));
  expect(await collector.session!.matchesHash(collector.session!.assemble())).toBe(true);
}

describe('v2 airtime', () => {
  it('cuts the clean 4 KiB transmission below 100 seconds', async () => {
    const bytes = buildFile(4096);
    const result = await prepareFile(new File([bytes], 'data.bin'));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.prepared.meta.compressed).toBe(false);
    expect(totalSeconds(result.prepared.frames, V2_PROFILE)).toBeLessThan(100);
    const v1 = await prepareFile(new File([bytes], 'data.bin'), 1);
    if (!v1.ok) throw new Error(v1.reason);
    expect(totalSeconds(v1.prepared.frames, V1_PROFILE)).toBeGreaterThan(190);
  });

  it('decodes a 4 KiB v2 file at 48 kHz', async () => {
    const bytes = buildFile(4096);
    const result = await prepareFile(new File([bytes], 'data.bin'));
    if (!result.ok) throw new Error(result.reason);
    const pcm = resample(renderFrames(result.prepared.frames, V2_PROFILE), SAMPLE_RATE, 48000);
    await collect(pcm, 48000, bytes);
  });

  it('decodes audio that ends on the last symbol', async () => {
    const bytes = buildFile(70);
    const result = await prepareFile(new File([bytes], 'tail.bin'));
    if (!result.ok) throw new Error(result.reason);
    const pcm = resample(renderFrames(result.prepared.frames, V2_PROFILE), SAMPLE_RATE, 48000);
    const decoder = new Decoder(48000, V2_PROFILE);
    const frames = [...decoder.push(pcm, 0), ...decoder.flush()];
    expect(frames.length).toBe(result.prepared.frames.length);
    const collector = new FrameCollector();
    for (const frame of frames) {
      const parsed = parseFrame(frame);
      expect(parsed.ok).toBe(true);
      if (parsed.ok) collector.accept(parsed.frame);
    }
    expect(collector.session?.complete).toBe(true);
    expect(Array.from(await collector.session!.decode())).toEqual(Array.from(bytes));
  });

  it('decodes a small v2 file at 44.1 kHz', async () => {
    const bytes = buildFile(70);
    const result = await prepareFile(new File([bytes], 'small.bin'));
    if (!result.ok) throw new Error(result.reason);
    const pcm = resample(renderFrames(result.prepared.frames, V2_PROFILE), SAMPLE_RATE, 44100);
    await collect(pcm, 44100, bytes);
  });

  it('decodes a compressed v2 file', async () => {
    const bytes = buildFile(4096, true);
    const result = await prepareFile(new File([bytes], 'text.txt'));
    if (!result.ok) throw new Error(result.reason);
    expect(result.prepared.meta.compressed).toBe(true);
    const pcm = resample(renderFrames(result.prepared.frames, V2_PROFILE), SAMPLE_RATE, 48000);
    await collect(pcm, 48000, bytes);
  });

  it('handles noise, echo and clock drift', async () => {
    const bytes = buildFile(512);
    const result = await prepareFile(new File([bytes], 'noisy.bin'));
    if (!result.ok) throw new Error(result.reason);
    const clean = renderFrames(result.prepared.frames, V2_PROFILE);
    const rate = 48000;
    const noisy = addNoise(clean, 20, 7);
    await collect(resample(noisy, SAMPLE_RATE, rate), rate, bytes);
    const echo = addEcho(resample(clean, SAMPLE_RATE, rate), rate, 15, 0.1);
    await collect(echo, rate, bytes);
    const drifted = resample(clean, SAMPLE_RATE, rate * (1 + 1000 / 1e6));
    await collect(drifted, rate, bytes);
  });

  it('survives clock drift on a full 4 KiB transfer', async () => {
    const bytes = buildFile(4096);
    const result = await prepareFile(new File([bytes], 'data.bin'));
    if (!result.ok) throw new Error(result.reason);
    const clean = renderFrames(result.prepared.frames, V2_PROFILE);
    const rate = 48000;
    for (const drift of [0.001, -0.001]) {
      const pcm = resample(clean, SAMPLE_RATE, rate * (1 + drift));
      await collect(pcm, rate, bytes);
    }
  });

  it('rejects speech-like noise', async () => {
    const rate = 48000;
    const next = rng(12);
    const speech = new Float32Array(rate * 3);
    for (let i = 0; i < speech.length; i++) {
      const burst = Math.sin((2 * Math.PI * (180 + 400 * next()) * i) / rate) * (next() < 0.5 ? 1 : 0.1);
      speech[i] = 0.05 * burst * (next() < 0.02 ? 8 : 1);
    }
    expect(decode(speech, rate)).toEqual([]);
  });
});

describe('protocol versions', () => {
  it('v1 frames still parse with their original layout', async () => {
    const bytes = new TextEncoder().encode('abc');
    const meta = { fileSize: bytes.length, sha256: await sha256(bytes), name: 'a.txt' };
    const parsed = parseFrame(encodeMetadataFrame(1, meta, 1));
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.frame.version ?? 1).toBe(1);
  });
});
