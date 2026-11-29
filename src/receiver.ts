// Microphone lifecycle and receive-session state. Owns reassembly and verification.
import workletUrl from './capture.worklet.js?url&no-inline';
import type { DecodeIn, DecodeOut } from './decode.worker.ts';
import { FrameCollector, type CollectEvent } from './protocol.ts';

export type ReceiveStatus =
  | 'idle'
  | 'starting'
  | 'listening'
  | 'waiting'
  | 'verifying'
  | 'verified'
  | 'mismatch'
  | 'error';

export type ReceiveUpdate = {
  status: ReceiveStatus;
  message: string;
  rms: number;
};

const REPLAY_TIMEOUT_MS = 7000;
const METER_MS = 50;

/**
 * One receive operation. Stopping releases the mic and keeps collected chunks;
 * starting again feeds a fresh worker into the same collector.
 */
export class Receiver {
  readonly collector = new FrameCollector();
  status: ReceiveStatus = 'idle';
  private context: AudioContext | null = null;
  private stream: MediaStream | null = null;
  private worker: Worker | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private node: AudioWorkletNode | null = null;
  private lastFrameAt = 0;
  private lastMeterAt = 0;
  private verification = 0;
  private update: (update: ReceiveUpdate) => void = () => {};
  private decodeProgress: ((processed: number) => void) | null = null;
  private decodeDone: (() => void) | null = null;
  private finishDecode: (() => void) | null = null;

  private readonly onVerified: (bytes: Uint8Array) => void;

  constructor(onVerified: (bytes: Uint8Array) => void) {
    this.onVerified = onVerified;
  }

  onChange(update: (update: ReceiveUpdate) => void): void {
    this.update = update;
  }

  private emit(status: ReceiveStatus, message: string, rms = 0): void {
    this.status = status;
    this.update({ status, message, rms });
  }

  async start(): Promise<void> {
    if (this.status === 'starting' || this.status === 'listening') return;
    this.emit('starting', 'Requesting microphone…');
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
        },
      });
    } catch (error) {
      this.emit('error', describeMicError(error));
      return;
    }
    // A stop during the permission prompt wins over the late grant.
    if ((this.status as ReceiveStatus) !== 'starting') {
      for (const track of stream.getTracks()) track.stop();
      return;
    }
    this.stream = stream;
    try {
      await this.listen();
    } catch (error) {
      this.stop();
      this.emit('error', `Audio start failed: ${(error as Error).message}`);
    }
  }

  private async listen(): Promise<void> {
    const stream = this.stream;
    if (!stream) return;
    const context = new AudioContext();
    this.context = context;
    const moduleReady = context.audioWorklet.addModule(workletUrl);
    const worker = this.spawnWorker();
    await Promise.all([context.resume(), moduleReady]);
    // A stop during startup wins over late audio setup.
    if (this.status !== 'starting' || this.worker !== worker) {
      if (this.worker === worker) {
        worker.terminate();
        this.worker = null;
      }
      return;
    }
    const channel = new MessageChannel();
    this.node = new AudioWorkletNode(context, 'capture');
    this.source = context.createMediaStreamSource(stream);
    this.source.connect(this.node);
    this.node.connect(context.destination); // silent: the worklet emits no output
    // Microphone samples travel worklet -> port2 -> worker without touching the main thread.
    this.node.port.postMessage({ port: channel.port2 }, [channel.port2]);
    worker.postMessage({ type: 'port', port: channel.port1 } satisfies DecodeIn, [channel.port1]);
    worker.postMessage({ type: 'rate', sampleRate: context.sampleRate } satisfies DecodeIn);
    this.lastFrameAt = performance.now();
    this.emit('listening', 'Listening');
  }

  private spawnWorker(): Worker {
    const worker = new Worker(new URL('./decode.worker.ts', import.meta.url), { type: 'module' });
    this.worker = worker;
    worker.onmessage = ({ data }: MessageEvent<DecodeOut>) => {
      if (data.type === 'rms') this.emitFrameLevel(data.rms);
      if (data.type === 'frame') this.onFrame(data.frame);
      if (data.type === 'progress') this.decodeProgress?.(data.processed);
      if (data.type === 'done') this.decodeDone?.();
    };
    return worker;
  }

  /**
   * Decode tones from an audio file (e.g. the WAV downloaded on the sender)
   * instead of the microphone. Completion waits for the worker to score the
   * final samples, so a short tail can't be cut off by the UI.
   */
  async decodeAudioFile(file: File): Promise<void> {
    if (this.status === 'starting' || this.status === 'listening') return;
    this.emit('starting', 'Reading audio…');
    let pcm: Float32Array;
    let sampleRate: number;
    try {
      // 24 kHz matches the sender's render rate; other rates are resampled here.
      const context = new OfflineAudioContext({ numberOfChannels: 1, length: 1, sampleRate: 24000 });
      const buffer = await context.decodeAudioData(await file.arrayBuffer());
      sampleRate = buffer.sampleRate;
      pcm = buffer.getChannelData(0);
    } catch {
      this.emit('error', 'That file could not be decoded as audio. Use the audio file saved by the sender.');
      return;
    }
    // A stop while reading wins over the late decode.
    if ((this.status as ReceiveStatus) !== 'starting') return;
    const worker = this.spawnWorker();
    const channel = new MessageChannel();
    worker.postMessage({ type: 'port', port: channel.port1 } satisfies DecodeIn, [channel.port1]);
    worker.postMessage({ type: 'rate', sampleRate } satisfies DecodeIn);
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    this.decodeProgress = (processed) => this.emitDecodingProgress(processed, pcm.length);
    this.decodeDone = () => resolveDone();
    this.finishDecode = () => resolveDone();
    const batch = sampleRate; // one second of samples per post
    try {
      for (let start = 0; start < pcm.length; start += batch) {
        if (this.worker !== worker) return;
        const end = Math.min(start + batch, pcm.length);
        const chunk = pcm.slice(start, end);
        channel.port2.postMessage(chunk, [chunk.buffer]);
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      if (this.worker !== worker) return;
      channel.port2.postMessage({ end: true });
      await done;
      if (this.worker !== worker) return;
    } finally {
      this.decodeProgress = null;
      this.decodeDone = null;
      this.finishDecode = null;
    }
    this.lastFrameAt = performance.now();
    if (this.collector.session) {
      this.emit('listening', `${this.message()} — decode the audio again or listen for a replay to fill gaps.`);
    } else {
      this.emit('idle', 'No Screech tones found in that audio.');
    }
  }

  private emitDecodingProgress(processed: number, total: number): void {
    const progress = `Decoding audio… ${Math.round((100 * processed) / total)}%`;
    const session = this.collector.session;
    this.emit(session ? 'listening' : 'starting', session ? `${this.message()} · ${progress}` : progress);
  }

  private emitFrameLevel(rms: number): void {
    if (this.status !== 'listening' && this.status !== 'waiting') return;
    const now = performance.now();
    if (now - this.lastMeterAt < METER_MS) return;
    this.lastMeterAt = now;
    this.update({ status: this.status, message: this.message(), rms });
  }

  private message(): string {
    const session = this.collector.session;
    if (!session) return 'Listening for a file';
    if (session.metadata.compressed) {
      return `${session.receivedChunks} of ${session.expectedChunks} chunks`;
    }
    return `${session.receivedBytes} of ${session.metadata.fileSize} bytes`;
  }

  private onFrame(frame: Parameters<FrameCollector['accept']>[0]): void {
    const event: CollectEvent = this.collector.accept(frame);
    this.lastFrameAt = performance.now();
    if (event.type === 'complete') {
      void this.verify();
      return;
    }
    if (event.type === 'conflict') {
      this.emit('listening', 'Another file is being sent. Clear this transfer to accept it.');
      return;
    }
    if (event.type === 'progress' || event.type === 'metadata') this.emit('listening', this.message());
  }

  private async verify(): Promise<void> {
    const session = this.collector.session;
    if (!session || this.status === 'verifying') return;
    const token = ++this.verification;
    this.stopListening();
    this.emit('verifying', 'Checking the file…');
    try {
      const file = await session.decode();
      const ok = await session.matchesHash(session.assemble());
      // Clearing or replacing the session mid-check must not restore a result.
      if (token !== this.verification || this.collector.session !== session) return;
      if (ok) {
        this.emit('verified', 'File received and verified');
        this.onVerified(file);
      } else {
        this.collector.clear();
        this.emit('mismatch', 'The file did not match. Start listening and play it again.');
      }
    } catch {
      if (token !== this.verification || this.collector.session !== session) return;
      this.collector.clear();
      this.emit('mismatch', 'The file could not be decoded. Start listening and play it again.');
    }
  }

  /** Tick from the UI: surfaces Waiting for replay during incomplete transfers. */
  checkReplay(): void {
    if (this.status !== 'listening') return;
    if (!this.collector.session) return;
    if (performance.now() - this.lastFrameAt > REPLAY_TIMEOUT_MS) this.emit('waiting', 'Waiting for replay');
  }

  /** Releases microphone and worker, keeping collected chunks. */
  stop(): void {
    this.stopListening();
    if (this.status !== 'verified' && this.status !== 'mismatch') this.emit('idle', 'Stopped');
  }

  private stopListening(): void {
    this.finishDecode?.();
    this.finishDecode = null;
    this.worker?.terminate();
    this.worker = null;
    this.node?.disconnect();
    this.node = null;
    this.source?.disconnect();
    this.source = null;
    for (const track of this.stream?.getTracks() ?? []) track.stop();
    this.stream = null;
    void this.context?.close();
    this.context = null;
  }

  clear(): void {
    this.verification++;
    this.collector.clear();
    this.emit('idle', 'Cleared. Start listening to receive another file.');
  }
}

function describeMicError(error: unknown): string {
  const name = (error as DOMException)?.name;
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return window.isSecureContext
      ? 'Microphone permission was denied. Allow it in the browser settings and try again.'
      : 'Microphone access needs HTTPS or http://localhost. Serve the app over one of those.';
  }
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return 'No microphone was found.';
  if (name === 'NotReadableError') return 'The microphone is busy in another app.';
  return `Microphone error: ${(error as Error)?.message ?? String(error)}`;
}
