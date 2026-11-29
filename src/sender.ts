// File preparation and Web Audio playback.
import { SAMPLE_RATE, renderFrames, totalSeconds } from './modem.ts';
import {
  MAX_FILE_SIZE,
  encodeDataFrames,
  encodeMetadataFrame,
  safeName,
  sha256,
  type Metadata,
} from './protocol.ts';

export type Prepared = {
  meta: Metadata;
  frames: Uint8Array[];
  transferId: number;
  seconds: number;
};

export type PrepareResult = { ok: true; prepared: Prepared } | { ok: false; reason: string };

export async function prepareFile(file: File): Promise<PrepareResult> {
  if (file.size > MAX_FILE_SIZE) {
    return { ok: false, reason: `${file.name} is ${file.size} bytes; the limit is ${MAX_FILE_SIZE}.` };
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.length > MAX_FILE_SIZE) {
    return { ok: false, reason: `File changed while reading; over ${MAX_FILE_SIZE} bytes.` };
  }
  const meta: Metadata = { fileSize: bytes.length, sha256: await sha256(bytes), name: safeName(file.name) };
  const transferId = new Uint32Array(1);
  crypto.getRandomValues(transferId);
  const frames = [encodeMetadataFrame(transferId[0], meta), ...encodeDataFrames(transferId[0], bytes)];
  return { ok: true, prepared: { meta, frames, transferId: transferId[0], seconds: totalSeconds(frames) } };
}

/** Renders frames into one 24 kHz buffer, yielding between frames so Stop can cancel. */
export async function renderPrepared(prepared: Prepared, cancelled: () => boolean): Promise<Float32Array | null> {
  const parts: Float32Array[] = [];
  let total = 0;
  for (const frame of prepared.frames) {
    if (cancelled()) return null;
    const part = renderFrames([frame]);
    parts.push(part);
    total += part.length;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  if (cancelled()) return null;
  const pcm = new Float32Array(total);
  let pos = 0;
  for (const part of parts) {
    pcm.set(part, pos);
    pos += part.length;
  }
  return pcm;
}

/** Encode mono PCM as a 16-bit WAV file so the tones can be shared as audio. */
export function wavBlob(pcm: Float32Array, sampleRate: number): Blob {
  const view = new DataView(new ArrayBuffer(44 + pcm.length * 2));
  const text = (offset: number, value: string) => {
    for (let i = 0; i < value.length; i++) view.setUint8(offset + i, value.charCodeAt(i));
  };
  text(0, 'RIFF');
  view.setUint32(4, 36 + pcm.length * 2, true);
  text(8, 'WAVE');
  text(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  text(36, 'data');
  view.setUint32(40, pcm.length * 2, true);
  for (let i = 0; i < pcm.length; i++) {
    const sample = Math.max(-1, Math.min(1, pcm[i]));
    view.setInt16(44 + i * 2, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
  }
  return new Blob([view.buffer], { type: 'audio/wav' });
}

export function play(
  context: AudioContext,
  pcm: Float32Array,
  onProgress: (elapsed: number) => void,
  onEnded: () => void,
): AudioBufferSourceNode {
  // The buffer is rendered at 24 kHz; Web Audio resamples for the output device.
  const buffer = context.createBuffer(1, pcm.length, SAMPLE_RATE);
  buffer.getChannelData(0).set(pcm);
  const source = context.createBufferSource();
  source.buffer = buffer;
  source.connect(context.destination);
  const startedAt = context.currentTime;
  const timer = setInterval(() => onProgress(context.currentTime - startedAt), 200);
  source.onended = () => {
    clearInterval(timer);
    onEnded();
  };
  source.start();
  return source;
}
