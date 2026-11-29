// Runs the streaming decoders off the main thread. Both wire versions are
// decoded in parallel so v1 and v2 WAVs and microphones work without a toggle.
import { Decoder, V1_PROFILE, V2_PROFILE } from './modem.ts';
import { parseFrame } from './protocol.ts';

export type DecodeIn =
  | { type: 'rate'; sampleRate: number }
  | { type: 'port'; port: MessagePort };
export type DecodeOut =
  | { type: 'frame'; frame: import('./protocol.ts').Frame }
  | { type: 'rms'; rms: number }
  | { type: 'progress'; processed: number }
  | { type: 'done' };

type PortIn = Float32Array | { end: true };

let decoders: Decoder[] = [];
let nextStart = 0;

function post(message: DecodeOut, transfer: Transferable[] = []): void {
  (self as unknown as Worker).postMessage(message, transfer);
}

function emitFrames(frames: Uint8Array[]): void {
  for (const bytes of frames) {
    const parsed = parseFrame(bytes);
    if (parsed.ok) post({ type: 'frame', frame: parsed.frame });
  }
}

self.onmessage = ({ data }: MessageEvent<DecodeIn>) => {
  if (data.type === 'rate') {
    decoders = [new Decoder(data.sampleRate, V1_PROFILE), new Decoder(data.sampleRate, V2_PROFILE)];
    nextStart = 0;
    return;
  }
  if (data.type !== 'port') return;
  data.port.onmessage = ({ data: samples }: MessageEvent<PortIn>) => {
    if (decoders.length === 0) return;
    if (!(samples instanceof Float32Array)) {
      if (samples?.end) {
        for (const decoder of decoders) emitFrames(decoder.flush());
        post({ type: 'done' });
      }
      return;
    }
    for (const decoder of decoders) emitFrames(decoder.push(samples, nextStart));
    nextStart += samples.length;
    post({ type: 'rms', rms: decoders[0].lastRms });
    post({ type: 'progress', processed: nextStart });
  };
};
