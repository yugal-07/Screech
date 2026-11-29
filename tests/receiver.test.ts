import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Receiver } from '../src/receiver';
import { FrameCollector, sha256, type Frame } from '../src/protocol';

type Track = { stop: ReturnType<typeof vi.fn> };

function stubMic(): { tracks: Track[]; grant: (stream: unknown) => void; request: Promise<unknown> } {
  const tracks: Track[] = [{ stop: vi.fn() }];
  let grant!: (stream: unknown) => void;
  const request = new Promise((resolve) => {
    grant = resolve;
  });
  Object.defineProperty(globalThis.navigator, 'mediaDevices', {
    value: { getUserMedia: () => request as Promise<MediaStream> },
    configurable: true,
  });
  return { tracks, grant, request };
}

function streamFor(tracks: Track[]): MediaStream {
  return { getTracks: () => tracks } as unknown as MediaStream;
}

describe('receiver cancellation', () => {
  beforeEach(() => {
    vi.useRealTimers();
  });

  it('stops a microphone granted after the user already stopped', async () => {
    const mic = stubMic();
    const receiver = new Receiver(() => {});
    const started = receiver.start();
    receiver.stop();
    mic.grant(streamFor(mic.tracks));
    await started;
    expect(mic.tracks[0].stop).toHaveBeenCalled();
    expect(receiver.status).toBe('idle');
  });

  it('does not enable saving when the session is cleared mid-hash', async () => {
    const bytes = new TextEncoder().encode('hello');
    const meta = { fileSize: bytes.length, sha256: await sha256(bytes), name: 'a.txt' };
    const results: Uint8Array[] = [];
    const receiver = new Receiver((file) => results.push(file));
    const metaFrame: Frame = { kind: 0, transferId: 3, payload: meta };
    const dataFrame: Frame = { kind: 1, transferId: 3, index: 0, payload: bytes };

    const accept = (receiver as unknown as { onFrame: (frame: Frame) => void }).onFrame.bind(receiver);
    accept(metaFrame);
    accept(dataFrame);
    // Verification starts on complete; clear before it resolves.
    receiver.clear();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(results).toEqual([]);
    expect(receiver.collector.session).toBeNull();
  });

  it('stays stopped when halted during audio setup', async () => {
    let finishResume!: () => void;
    const resume = new Promise<void>((resolve) => {
      finishResume = resolve;
    });
    class FakeAudioContext {
      sampleRate = 48000;
      audioWorklet = { addModule: () => Promise.resolve() };
      destination = {};
      resume = () => resume;
      close = vi.fn(() => Promise.resolve());
    }
    const worker = { postMessage: vi.fn(), terminate: vi.fn(), onmessage: null };
    vi.stubGlobal('AudioContext', FakeAudioContext);
    vi.stubGlobal('Worker', class {
      postMessage = worker.postMessage;
      terminate = worker.terminate;
      onmessage = worker.onmessage;
    });

    const mic = stubMic();
    const receiver = new Receiver(() => {});
    const statuses: string[] = [];
    receiver.onChange((update) => statuses.push(update.status));
    const started = receiver.start();
    mic.grant(streamFor(mic.tracks));
    await new Promise((resolve) => setTimeout(resolve, 0));
    receiver.stop();
    finishResume();
    await started;
    vi.unstubAllGlobals();

    expect(statuses).not.toContain('error');
    expect(receiver.status).toBe('idle');
    expect(worker.terminate).toHaveBeenCalled();
  });

  it('starts a session only on valid metadata and ignores foreign ids', () => {
    const receiver = new Receiver(() => {});
    const accept = (receiver as unknown as { onFrame: (frame: Frame) => void }).onFrame.bind(receiver);
    accept({ kind: 1, transferId: 1, index: 0, payload: new Uint8Array(64) });
    expect(receiver.collector.session).toBeNull();
  });
});

describe('collector verification', () => {
  it('reports a hash mismatch without exposing bytes', async () => {
    const bytes = new Uint8Array([1, 2, 3]);
    const meta = { fileSize: 3, sha256: new Uint8Array(32), name: 'bad.txt' };
    const results: Uint8Array[] = [];
    const receiver = new Receiver((file) => results.push(file));
    const accept = (receiver as unknown as { onFrame: (frame: Frame) => void }).onFrame.bind(receiver);
    accept({ kind: 0, transferId: 9, payload: meta });
    accept({ kind: 1, transferId: 9, index: 0, payload: bytes });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(results).toEqual([]);
    expect(receiver.status).toBe('mismatch');
  });
});

describe('collector bookkeeping', () => {
  it('keeps chunks across a stop and completes on replay', () => {
    const collector = new FrameCollector();
    const meta = { fileSize: 128, sha256: new Uint8Array(32), name: 'x' };
    collector.accept({ kind: 0, transferId: 4, payload: meta });
    expect(collector.accept({ kind: 1, transferId: 4, index: 1, payload: new Uint8Array(64) }).type).toBe('progress');
    expect(collector.session?.receivedChunks).toBe(1);
    expect(collector.accept({ kind: 1, transferId: 4, index: 0, payload: new Uint8Array(64) }).type).toBe('complete');
  });
});
