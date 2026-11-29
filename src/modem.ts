// Audio modem: configurable 4-FSK. No DOM APIs.
import { parseFrame } from './protocol.ts';

export const SAMPLE_RATE = 24000;
export const TONE_HZ = [1250, 1625, 2000, 2375] as const;
export const SYNC_BYTES = new Uint8Array([0xd3, 0x91, 0xc5, 0xa7]);
export const TRAINING_SYMBOLS = 32;
export const GUARD_MS = 64;
export const AMPLITUDE = 0.2;
export const SYMBOL_SAMPLES = (SAMPLE_RATE * 8) / 1000; // 8 ms, v1

const FADE_SAMPLES = SAMPLE_RATE / 1000; // 1 ms
const RING = 8192; // power-of-two hop history (~8 s at 1 kHz hops)

export type ModemProfile = {
  symbolMs: number;
  tones: readonly number[];
  windowMs: number;
  trainingSymbols: number;
  syncBytes: Uint8Array;
  guardMs: number;
  timingEvery: number;
  confidence: number;
  timingShare: number;
  minRms: number;
};

export const V1_PROFILE: ModemProfile = {
  symbolMs: 8,
  tones: TONE_HZ,
  windowMs: 6,
  trainingSymbols: TRAINING_SYMBOLS,
  syncBytes: SYNC_BYTES,
  guardMs: GUARD_MS,
  timingEvery: 16,
  confidence: 2,
  timingShare: 0.25,
  minRms: 0.002,
};

// Shorter symbols need a shorter window and wider tone spacing, or adjacent
// tones stop being separable.
export const V2_PROFILE: ModemProfile = {
  symbolMs: 4,
  tones: [1000, 2000, 3000, 4000],
  windowMs: 4,
  trainingSymbols: TRAINING_SYMBOLS,
  syncBytes: SYNC_BYTES,
  guardMs: 32,
  timingEvery: 12,
  confidence: 2,
  timingShare: 0.25,
  minRms: 0.002,
};

const samplesPerSymbol = (p: ModemProfile) => Math.round((SAMPLE_RATE * p.symbolMs) / 1000);
const guardSamples = (p: ModemProfile) => Math.round((SAMPLE_RATE * p.guardMs) / 1000);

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
export function bodySymbols(frameBytes: Uint8Array, timingEvery: number = 16): number[] {
  const symbols: number[] = [];
  const total = frameBytes.length;
  frameBytes.forEach((byte, i) => {
    symbols.push(...byteSymbols(byte));
    if ((i + 1) % timingEvery === 0 && i + 1 < total) symbols.push(3, 0, 3, 0);
  });
  return symbols;
}

/** Full symbol sequence of one frame, guard excluded. */
export function frameSymbols(frameBytes: Uint8Array, p: ModemProfile = V1_PROFILE): number[] {
  const training = Array.from({ length: p.trainingSymbols }, (_, i) => (i % 2 === 0 ? 0 : 3));
  return [...training, ...bytesSymbols(p.syncBytes), ...bodySymbols(frameBytes, p.timingEvery)];
}

function frameSymbolCount(bodyBytes: number, p: ModemProfile): number {
  const timingGroups = Math.max(0, Math.floor((bodyBytes - 1) / p.timingEvery));
  return p.trainingSymbols + p.syncBytes.length * 4 + 4 * bodyBytes + 4 * timingGroups;
}

/** Sample count for one frame of `bodyBytes` payload bytes, guard included. */
export function frameRenderSamples(bodyBytes: number, p: ModemProfile = V1_PROFILE): number {
  return guardSamples(p) + frameSymbolCount(bodyBytes, p) * samplesPerSymbol(p);
}

/** Playback seconds for one frame of `bodyBytes` payload bytes. */
export function frameSeconds(bodyBytes: number, p: ModemProfile = V1_PROFILE): number {
  return frameRenderSamples(bodyBytes, p) / SAMPLE_RATE;
}

const waveCache = new WeakMap<ModemProfile, Float32Array[]>();

/** One integer-cycle tone table per symbol; every tone completes a whole number
 * of cycles in a symbol, so symbols can be copied instead of synthesised. */
function toneWaves(p: ModemProfile): Float32Array[] {
  let waves = waveCache.get(p);
  if (!waves) {
    const n = samplesPerSymbol(p);
    waves = p.tones.map((hz) => {
      const wave = new Float32Array(n);
      for (let i = 0; i < n; i++) wave[i] = AMPLITUDE * Math.sin((2 * Math.PI * hz * i) / SAMPLE_RATE);
      return wave;
    });
    waveCache.set(p, waves);
  }
  return waves;
}

/** Render one frame into `out` starting at `offset`; returns samples written. */
export function renderFrameInto(
  out: Float32Array,
  offset: number,
  frameBytes: Uint8Array,
  p: ModemProfile = V1_PROFILE,
): number {
  const guard = guardSamples(p);
  const waves = toneWaves(p);
  const symLen = samplesPerSymbol(p);
  let pos = offset + guard;
  for (const symbol of frameSymbols(frameBytes, p)) {
    out.set(waves[symbol], pos);
    pos += symLen;
  }
  for (let i = 0; i < FADE_SAMPLES; i++) {
    const gain = i / FADE_SAMPLES;
    out[offset + guard + i] *= gain;
    out[pos - 1 - i] *= gain;
  }
  return pos - offset;
}

/** Render one frame as mono PCM at 24 kHz. */
export function renderFrame(frameBytes: Uint8Array, p: ModemProfile = V1_PROFILE): Float32Array {
  const out = new Float32Array(frameRenderSamples(frameBytes.length, p));
  renderFrameInto(out, 0, frameBytes, p);
  return out;
}

/** Concatenate several rendered frames into one buffer. */
export function renderFrames(frames: Uint8Array[], p: ModemProfile = V1_PROFILE): Float32Array {
  let total = 0;
  for (const frame of frames) total += frameRenderSamples(frame.length, p);
  const out = new Float32Array(total);
  let pos = 0;
  for (const frame of frames) pos += renderFrameInto(out, pos, frame, p);
  return out;
}

export function totalSeconds(frames: Uint8Array[], p: ModemProfile = V1_PROFILE): number {
  return frames.reduce((sum, frame) => sum + frameSeconds(frame.length, p), 0);
}

/** One Hann window for a slice of `n` samples; identical for every hop at a rate. */
export function hannWindow(n: number): Float32Array {
  const window = new Float32Array(n);
  for (let i = 0; i < n; i++) window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1));
  return window;
}

type ToneCache = { coeffs: Float64Array; scratch: Float32Array };
const toneCache = new Map<string, ToneCache>();

function getToneCache(n: number, sampleRate: number, tones: readonly number[]): ToneCache {
  const key = `${sampleRate}|${n}|${tones.join(',')}`;
  let cache = toneCache.get(key);
  if (!cache) {
    cache = {
      coeffs: Float64Array.from(tones, (hz) => 2 * Math.cos((2 * Math.PI * hz) / sampleRate)),
      scratch: new Float32Array(n),
    };
    toneCache.set(key, cache);
  }
  return cache;
}

/** Goertzel powers at every tone for one window; windowed samples are shared. */
function tonePowersInto(
  samples: Float32Array,
  window: Float32Array,
  cache: ToneCache,
  tones: readonly number[],
  out: Float32Array,
): number {
  const n = samples.length;
  const scratch = cache.scratch;
  let sumSquares = 0;
  for (let i = 0; i < n; i++) {
    const sample = samples[i];
    scratch[i] = sample * window[i];
    sumSquares += sample * sample;
  }
  for (let t = 0; t < tones.length; t++) {
    const c = cache.coeffs[t];
    let s1 = 0;
    let s2 = 0;
    for (let i = 0; i < n; i++) {
      const s0 = scratch[i] + c * s1 - s2;
      s2 = s1;
      s1 = s0;
    }
    out[t] = s1 * s1 + s2 * s2 - c * s1 * s2;
  }
  return Math.sqrt(sumSquares / n);
}

export type SymbolReading = { tone: number; ratio: number; share: number };

/** Strongest tone at a scored window, with its confidence ratio over the runner-up. */
export function readSymbol(powers: Float32Array): SymbolReading {
  let best = 0;
  let second = 1;
  if (powers[second] > powers[best]) [best, second] = [second, best];
  for (let i = 2; i < powers.length; i++) {
    if (powers[i] > powers[best]) {
      second = best;
      best = i;
    } else if (powers[i] > powers[second]) {
      second = i;
    }
  }
  let total = 0;
  for (const power of powers) total += power;
  const runner = powers[second];
  const share = total > 0 ? powers[best] / total : 0;
  return { tone: best, ratio: runner > 0 ? powers[best] / runner : Infinity, share };
}

/** Validate a decoded frame's bytes against the protocol. */
export function validFrame(bytes: Uint8Array): boolean {
  return parseFrame(bytes).ok;
}

const syncCache = new WeakMap<ModemProfile, number[]>();
function syncSymbols(p: ModemProfile): number[] {
  let symbols = syncCache.get(p);
  if (!symbols) {
    symbols = bytesSymbols(p.syncBytes);
    syncCache.set(p, symbols);
  }
  return symbols;
}

type ReadState = {
  startHop: number; // sync-end hop the frame was found at
  pos: number; // fractional position of the last symbol read
  rate: number; // estimated symbol spacing in hops, updated by timing groups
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
  private readonly p: ModemProfile;
  private readonly sr: number;
  private readonly symMs: number;
  private readonly half: number;
  private readonly winLen: number;
  private readonly window: Float32Array;
  private readonly toneCache: ToneCache;
  private readonly scorePowers = new Float32Array(4);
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

  constructor(sampleRate: number, profile: ModemProfile = V1_PROFILE) {
    this.sampleRate = sampleRate;
    this.p = profile;
    this.sr = sampleRate;
    this.symMs = profile.symbolMs;
    this.half = Math.round((profile.windowMs / 2 / 1000) * sampleRate);
    this.winLen = this.half * 2;
    this.window = hannWindow(this.winLen);
    this.toneCache = getToneCache(this.winLen, sampleRate, profile.tones);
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

  /** Score the trailing lookahead at end of input and drain remaining frames. */
  flush(): Uint8Array[] {
    const pending = this.pending;
    if (pending === null) return this.drain();
    const tail = new Float32Array(Math.round(0.032 * this.sr));
    this.push(tail, this.pendingStart + pending.length);
    return this.drain();
  }

  drain(): Uint8Array[] {
    const frames = this.frames;
    this.frames = [];
    return frames;
  }

  /** Strongest tone at an already-scored hop. */
  readAt(hop: number): SymbolScores | null {
    if (!this.valid(hop)) return null;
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
      const rms = tonePowersInto(
        slice,
        this.window,
        this.toneCache,
        this.p.tones,
        this.scorePowers,
      );
      const slot = (this.endHop % RING) * 4;
      this.powers.set(this.scorePowers, slot);
      this.rmss[this.endHop % RING] = rms;
      this.lastRms = rms;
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
          pos: this.scanHop,
          rate: this.symMs,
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
    const sync = syncSymbols(this.p);
    const count = sync.length;
    const first = hop - this.symMs * (this.p.trainingSymbols + count);
    if (first < this.scoreFloor || !this.valid(hop)) return null;
    for (let k = 0; k < count; k++) {
      if (!this.confident(hop - this.symMs * k, sync[count - 1 - k])) return null;
    }
    if (this.rms(hop) < this.p.minRms) return null;
    let trained = 0;
    for (let k = 0; k < this.p.trainingSymbols; k++) {
      const expected = (this.p.trainingSymbols - 1 - k) % 2 === 0 ? 0 : 3;
      if (this.confident(hop - this.symMs * (count + k), expected)) trained++;
    }
    if (trained < this.p.trainingSymbols - 4) return null;
    let sum = 0;
    for (let k = 0; k < count; k++) sum += this.share(hop - this.symMs * k, sync[count - 1 - k]);
    for (let k = 0; k < this.p.trainingSymbols; k++) {
      const expected = (this.p.trainingSymbols - 1 - k) % 2 === 0 ? 0 : 3;
      sum += this.share(hop - this.symMs * (count + k), expected);
    }
    return sum / (count + this.p.trainingSymbols);
  }

  private confident(hop: number, tone: number): boolean {
    const reading = this.readAt(hop);
    return reading !== null && reading.tone === tone && reading.ratio >= this.p.confidence;
  }

  private share(hop: number, tone: number): number {
    let total = 0;
    for (let i = 0; i < 4; i++) total += this.power(hop, i);
    return total > 0 ? this.power(hop, tone) / total : 0;
  }

  private advance(): 'wait' | 'progress' {
    const read = this.read!;
    if (read.awaitingTiming) return this.timing(read);
    const hop = Math.round(read.pos + read.rate);
    if (hop < this.scoreFloor) return this.fail();
    if (hop >= this.endHop) return 'wait';
    const reading = this.readAt(hop)!;
    read.pos += read.rate;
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
      if (length < 1 || length > 255) return this.fail();
      read.bodyLength = 13 + length;
    }
    if (count === read.bodyLength) return this.finish(read);
    if (count % this.p.timingEvery === 0) {
      read.awaitingTiming = true;
      return this.timing(read);
    }
    return 'progress';
  }

  /** Re-align on the 3,0,3,0 group and fold the residual into the symbol rate. */
  private timing(read: ReadState): 'wait' | 'progress' {
    const base = Math.round(read.pos + read.rate);
    if (base + 26 >= this.endHop) return 'wait';
    let best = 0;
    let bestShare = 0;
    for (const delta of [0, -1, 1, -2, 2]) {
      let sum = 0;
      for (let k = 0; k < 4; k++) {
        sum += this.share(Math.round(read.pos + read.rate * (k + 1)) + delta, k % 2 === 0 ? 3 : 0);
      }
      const mean = sum / 4;
      if (mean > bestShare) {
        bestShare = mean;
        best = delta;
      }
    }
    const shift = bestShare >= this.p.timingShare ? best : 0;
    read.pos += 4 * read.rate + shift; // four timing symbols plus the residual
    read.rate += shift / (4 * this.p.timingEvery);
    read.awaitingTiming = false;
    return 'progress';
  }

  private finish(read: ReadState): 'progress' {
    const bytes = Uint8Array.from(read.bytes);
    if (validFrame(bytes)) {
      this.frames.push(bytes);
      // Re-scan from just past this frame's sync; timing corrections can push
      // the nominal read cursor past the start of the next frame.
      this.scanHop = Math.max(this.scanHop, read.startHop + 2 * this.symMs);
    } else {
      this.scanHop = Math.max(this.scanHop, read.startHop + this.symMs);
    }
    this.read = null;
    return 'progress';
  }

  private fail(): 'progress' {
    const read = this.read!;
    this.scanHop = Math.max(this.scanHop, read.startHop + this.symMs);
    this.read = null;
    return 'progress';
  }
}
