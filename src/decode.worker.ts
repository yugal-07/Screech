// Runs the streaming decoder off the main thread.
import { Decoder } from './modem.ts';
import { parseFrame } from './protocol.ts';

export type DecodeIn =
  | { type: 'rate'; sampleRate: number }
  | { type: 'port'; port: MessagePort };
export type DecodeOut =
  | { type: 'frame'; frame: import('./protocol.ts').Frame }
  | { type: 'rms'; rms: number }
  | { type: 'ready' };

let decoder: Decoder | null = null;
let nextStart = 0;

function post(message: DecodeOut, transfer: Transferable[] = []): void {
  (self as unknown as Worker).postMessage(message, transfer);
}

self.onmessage = ({ data }: MessageEvent<DecodeIn>) => {
  if (data.type === 'rate') {
    decoder = new Decoder(data.sampleRate);
    nextStart = 0;
    post({ type: 'ready' });
    return;
  }
  if (data.type !== 'port') return;
  data.port.onmessage = ({ data: samples }: MessageEvent<Float32Array>) => {
    if (!decoder) return;
    const frames: Uint8Array[] = decoder.push(samples, nextStart);
    nextStart += samples.length;
    for (const bytes of frames) {
      const parsed = parseFrame(bytes);
      if (parsed.ok) post({ type: 'frame', frame: parsed.frame });
    }
    post({ type: 'rms', rms: decoder.lastRms });
  };
};
