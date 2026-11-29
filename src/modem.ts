// Audio modem: 4-FSK, 8 ms symbols, 2 bits per symbol. No DOM APIs.
import { parseFrame } from './protocol.ts';

export const SAMPLE_RATE = 24000;
export const SYMBOL_SAMPLES = SAMPLE_RATE / 125; // 8 ms
export const TONE_HZ = [1250, 1625, 2000, 2375] as const;
export const TRAINING_SYMBOLS = 32;
export const SYNC_BYTES = new Uint8Array([0xd3, 0x91, 0xc5, 0xa7]);
export const GUARD_MS = 64;
export const AMPLITUDE = 0.2;
const FADE_SAMPLES = SAMPLE_RATE / 1000; // 1 ms

/** Symbols for a byte, most-significant pair first. */
export function byteSymbols(byte: number): number[] {
  return [(byte >> 6) & 3, (byte >> 4) & 3, (byte >> 2) & 3, byte & 3];
}

export function bytesSymbols(bytes: Uint8Array): number[] {
  const symbols: number[] = [];
  for (const byte of bytes) symbols.push(...byteSymbols(byte));
  return symbols;
}

/** Body symbols of a frame: data symbols plus a 3,0,3,0 group after each 16 bytes. */
export function bodySymbols(frameBytes: Uint8Array): number[] {
  const symbols: number[] = [];
  const total = frameBytes.length;
  frameBytes.forEach((byte, i) => {
    symbols.push(...byteSymbols(byte));
    if ((i + 1) % 16 === 0 && i + 1 < total) symbols.push(3, 0, 3, 0);
  });
  return symbols;
}

/** Full symbol sequence of one frame, guard excluded. */
export function frameSymbols(frameBytes: Uint8Array): number[] {
  const training = Array.from({ length: TRAINING_SYMBOLS }, (_, i) => (i % 2 === 0 ? 0 : 3));
  return [...training, ...bytesSymbols(SYNC_BYTES), ...bodySymbols(frameBytes)];
}

/** Playback seconds for one frame of `frameBytes.length` body bytes. */
export function frameSeconds(bodyBytes: number): number {
  return (GUARD_MS + (frameSymbols(new Uint8Array(bodyBytes)).length * SYMBOL_SAMPLES * 1000) / SAMPLE_RATE) / 1000;
}

/** Render one frame as mono PCM at 24 kHz. */
export function renderFrame(frameBytes: Uint8Array): Float32Array {
  const guard = (GUARD_MS * SAMPLE_RATE) / 1000;
  const symbols = frameSymbols(frameBytes);
  const out = new Float32Array(guard + symbols.length * SYMBOL_SAMPLES);
  const twoPiF = TONE_HZ.map((hz) => (2 * Math.PI * hz) / SAMPLE_RATE);
  let phase = 0;
  let pos = guard;
  for (const symbol of symbols) {
    const step = twoPiF[symbol];
    for (let i = 0; i < SYMBOL_SAMPLES; i++) {
      out[pos++] = AMPLITUDE * Math.sin(phase);
      phase += step;
    }
    if (phase > Math.PI * 2) phase -= Math.PI * 2;
  }
  for (let i = 0; i < FADE_SAMPLES; i++) {
    const gain = i / FADE_SAMPLES;
    out[guard + i] *= gain;
    out[out.length - 1 - i] *= gain;
  }
  return out;
}

/** Concatenate several rendered frames into one buffer. */
export function renderFrames(frames: Uint8Array[]): Float32Array {
  const parts = frames.map(renderFrame);
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Float32Array(total);
  let pos = 0;
  for (const part of parts) {
    out.set(part, pos);
    pos += part.length;
  }
  return out;
}

export function totalSeconds(frames: Uint8Array[]): number {
  return frames.reduce((sum, frame) => sum + frameSeconds(frame.length), 0);
}

export type ToneSample = { powers: Float32Array; rms: number };

/** One Hann window for a slice of `n` samples; identical for every hop at a rate. */
export function hannWindow(n: number): Float32Array {
  const window = new Float32Array(n);
  for (let i = 0; i < n; i++) window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1));
  return window;
}

/** Hann-windowed Goertzel powers at the four tones for one window of samples. */
export function tonePowers(
  samples: Float32Array,
  sampleRate: number,
  window = hannWindow(samples.length),
): ToneSample {
  const n = samples.length;
  const powers = new Float32Array(4);
  let sumSquares = 0;
  for (const [index, hz] of TONE_HZ.entries()) {
    const c = 2 * Math.cos((2 * Math.PI * hz) / sampleRate);
    let s1 = 0;
    let s2 = 0;
    for (let i = 0; i < n; i++) {
      const s0 = samples[i] * window[i] + c * s1 - s2;
      s2 = s1;
      s1 = s0;
    }
    powers[index] = s1 * s1 + s2 * s2 - c * s1 * s2;
  }
  for (let i = 0; i < n; i++) sumSquares += samples[i] * samples[i];
  return { powers, rms: Math.sqrt(sumSquares / n) };
}

export type SymbolReading = { tone: number; ratio: number; share: number };

/** Strongest tone at a scored window, with its confidence ratio over the runner-up. */
export function readSymbol(powers: Float32Array): SymbolReading {
  let best = 0;
  let second = 1;
  if (powers[second] > powers[best]) [best, second] = [second, best];
  for (let i = 2; i < 4; i++) {
    if (powers[i] > powers[best]) {
      second = best;
      best = i;
    } else if (powers[i] > powers[second]) {
      second = i;
    }
  }
  let total = 0;
  for (let i = 0; i < 4; i++) total += powers[i];
  const runner = powers[second];
  const share = total > 0 ? powers[best] / total : 0;
  return { tone: best, ratio: runner > 0 ? powers[best] / runner : Infinity, share };
}

/** Validate a decoded frame's bytes against the protocol. */
export function validFrame(bytes: Uint8Array): boolean {
  return parseFrame(bytes).ok;
}

const WINDOW_MS = 6;
const MIN_RMS = 0.002;
const CONFIDENCE = 2; // winner power must be at least twice the runner-up
const TIMING_SHARE = 0.25; // mean tone share for a usable timing group
const RING = 8192; // power-of-two hop history (~8 s at 1 kHz hops)

type ReadState = {
  startHop: number; // sync-end hop the frame was found at
  hop: number; // nominal grid hop of the last symbol read
  offset: number; // millisecond correction applied to the grid
  bytes: number[];
  partial: number;
  symbolsInByte: number;
  bodyLength: number; // 0 until the header is in
  awaitingTiming: boolean; // a timing group is due before the next data symbol
};

export type SymbolScores = { tone: number; ratio: number; share: number; rms: number };

/**
 * Streaming 4-FSK frame decoder. Feed it mono PCM batches with their absolute
 * start sample index; it emits complete, CRC-valid frame bytes.
 */
export class Decoder {
  readonly sampleRate: number;
  private readonly sr: number;
  private readonly half: number;
  private readonly winLen: number;
  private readonly window: Float32Array;
  private readonly powers = new Float32Array(RING * 4);
  private readonly rmss = new Float32Array(RING);
  private scoreFloor = 0; // hops below this are invalid
  private endHop = 0; // next hop to score
  private scanHop = 0;
  private read: ReadState | null = null;
  private pending: Float32Array | null = null;
  private pendingStart = 0;
  private frames: Uint8Array[] = [];
  lastRms = 0;

  constructor(sampleRate: number) {
    this.sampleRate = sampleRate;
    this.sr = sampleRate;
    this.half = Math.round((WINDOW_MS / 2 / 1000) * sampleRate);
    this.winLen = this.half * 2;
    this.window = hannWindow(this.winLen);
  }

  push(samples: Float32Array, startIndex: number): Uint8Array[] {
    if (this.pending !== null && startIndex !== this.pendingStart + this.pending.length) {
      this.onGap(startIndex);
    }
    if (this.pending === null) {
      this.pending = samples.slice();
      this.pendingStart = startIndex;
    } else {
      const merged = new Float32Array(this.pending.length + samples.length);
      merged.set(this.pending);
      merged.set(samples, this.pending.length);
      this.pending = merged;
    }
    this.score();
    this.step();
    return this.drain();
  }

  drain(): Uint8Array[] {
    const frames = this.frames;
    this.frames = [];
    return frames;
  }

  /** Strongest tone at an already-scored hop. */
  readAt(hop: number): SymbolScores | null {    if (!this.valid(hop)) return null;
    const slot = (hop % RING) * 4;
    const p = this.powers.subarray(slot, slot + 4);
    const reading = readSymbol(p);
    return { ...reading, rms: this.rmss[hop % RING] };
  }

  private valid(hop: number): boolean {
    return hop >= this.scoreFloor && hop < this.endHop;
  }

  private power(hop: number, tone: number): number {
    return this.powers[(hop % RING) * 4 + tone];
  }

  private rms(hop: number): number {
    return this.rmss[hop % RING];
  }

  private onGap(startIndex: number): void {
    this.read = null;
    this.pending = null;
    const hop = Math.floor((startIndex * 1000) / this.sr);
    this.scoreFloor = Math.max(this.scoreFloor, hop);
    this.endHop = Math.max(this.endHop, hop);
    this.scanHop = Math.max(this.scanHop, hop);
  }

  private score(): void {
    const pending = this.pending!;
    while (true) {
      const center = Math.round((this.endHop * this.sr) / 1000);
      const from = center - this.half;
      if (from + this.winLen > this.pendingStart + pending.length) break;
      if (from < this.pendingStart) {
        this.scoreFloor = Math.max(this.scoreFloor, this.endHop + 1);
        this.endHop++;
        continue;
      }
      const slice = pending.subarray(from - this.pendingStart, from - this.pendingStart + this.winLen);
      const sample = tonePowers(slice, this.sr, this.window);
      const slot = (this.endHop % RING) * 4;
      this.powers.set(sample.powers, slot);
      this.rmss[this.endHop % RING] = sample.rms;
      this.lastRms = sample.rms;
      this.endHop++;
    }
    const keep = Math.round((this.endHop * this.sr) / 1000) - this.half;
    if (keep > this.pendingStart) {
      const drop = Math.min(keep - this.pendingStart, pending.length);
      this.pending = pending.subarray(drop);
      this.pendingStart += drop;
    }
  }

  private step(): void {
    for (let guard = 0; guard < 100000; guard++) {
      if (this.read) {
        const result = this.advance();
        if (result === 'wait') return;
        continue;
      }
      if (this.scanHop < this.scoreFloor) this.scanHop = this.scoreFloor;
      if (this.endHop <= this.scanHop + 2) return;
      const mean = this.detect(this.scanHop);
      const near = (hop: number) => this.detect(hop) ?? -1;
      if (
        mean !== null &&
        mean >= near(this.scanHop - 2) &&
        mean >= near(this.scanHop - 1) &&
        mean > near(this.scanHop + 1) &&
        mean > near(this.scanHop + 2)
      ) {
        this.read = {
          startHop: this.scanHop,
          hop: this.scanHop,
          offset: 0,
          bytes: [],
          partial: 0,
          symbolsInByte: 0,
          bodyLength: 0,
          awaitingTiming: false,
        };
      } else {
        this.scanHop++;
      }
    }
  }

  /** Mean tone share when `hop` is the last sync symbol, or null. */
  private detect(hop: number): number | null {
    const first = hop - 8 * (TRAINING_SYMBOLS + 16); // 376 hops before the sync end
    if (first < this.scoreFloor || !this.valid(hop)) return null;
    const sync = bytesSymbols(SYNC_BYTES);
    let matches = 0;
    for (let k = 0; k < 16; k++) {
      if (this.confident(hop - 8 * k, sync[15 - k])) matches++;
    }
    if (matches < 16) return null;
    if (this.rms(hop) < MIN_RMS) return null;
    let trained = 0;
    for (let k = 0; k < TRAINING_SYMBOLS; k++) {
      const expected = (TRAINING_SYMBOLS - 1 - k) % 2 === 0 ? 0 : 3;
      if (this.confident(hop - 8 * (16 + k), expected)) trained++;
    }
    if (trained < 28) return null;
    let sum = 0;
    for (let k = 0; k < 16; k++) sum += this.share(hop - 8 * k, sync[15 - k]);
    for (let k = 0; k < TRAINING_SYMBOLS; k++) {
      const expected = (TRAINING_SYMBOLS - 1 - k) % 2 === 0 ? 0 : 3;
      sum += this.share(hop - 8 * (16 + k), expected);
    }
    return sum / (16 + TRAINING_SYMBOLS);
  }

  private confident(hop: number, tone: number): boolean {
    const reading = this.readAt(hop);
    return reading !== null && reading.tone === tone && reading.ratio >= CONFIDENCE;
  }

  private share(hop: number, tone: number): number {
    const total = this.power(hop, 0) + this.power(hop, 1) + this.power(hop, 2) + this.power(hop, 3);
    return total > 0 ? this.power(hop, tone) / total : 0;
  }

  private advance(): 'wait' | 'progress' {
    const read = this.read!;
    if (read.awaitingTiming) return this.timing(read);
    const hop = read.hop + 8 + read.offset;
    if (hop < this.scoreFloor) return this.fail();
    if (hop >= this.endHop) return 'wait';
    const reading = this.readAt(hop)!;
    read.hop += 8;
    read.partial = (read.partial << 2) | reading.tone;
    read.symbolsInByte++;
    if (read.symbolsInByte < 4) return 'progress';
    const byte = read.partial & 0xff;
    read.partial = 0;
    read.symbolsInByte = 0;
    read.bytes.push(byte);
    const count = read.bytes.length;
    if (count === 9) {
      const length = byte;
      if (length < 1 || length > 101) return this.fail();
      read.bodyLength = 13 + length;
    }
    if (count === read.bodyLength) return this.finish(read);
    if (count % 16 === 0 && count < read.bodyLength) {
      read.awaitingTiming = true;
      return this.timing(read);
    }
    return 'progress';
  }

  /** Re-align on the 3,0,3,0 group after every 16 body bytes. */
  private timing(read: ReadState): 'wait' | 'progress' {
    const base = read.hop + 8 + read.offset;
    if (base + 26 >= this.endHop) return 'wait';
    let best = read.offset;
    let bestShare = 0;
    for (const delta of [0, -1, 1, -2, 2]) {
      let sum = 0;
      for (let k = 0; k < 4; k++) sum += this.share(base + 8 * k + delta, k % 2 === 0 ? 3 : 0);
      const mean = sum / 4;
      if (mean > bestShare) {
        bestShare = mean;
        best = delta;
      }
    }
    read.offset = bestShare >= TIMING_SHARE ? best : read.offset;
    read.hop += 32; // four timing symbols
    read.awaitingTiming = false;
    return 'progress';
  }

  private finish(read: ReadState): 'progress' {
    const bytes = Uint8Array.from(read.bytes);
    if (validFrame(bytes)) {
      this.frames.push(bytes);
      this.scanHop = Math.max(this.scanHop, read.hop + 1);
    } else {
      this.scanHop = Math.max(this.scanHop, read.startHop + 8);
    }
    this.read = null;
    return 'progress';
  }

  private fail(): 'progress' {
    const read = this.read!;
    this.scanHop = Math.max(this.scanHop, read.startHop + 8);
    this.read = null;
    return 'progress';
  }


}

