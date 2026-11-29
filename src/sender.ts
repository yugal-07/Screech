// File preparation and Web Audio playback.
import {
  SAMPLE_RATE,
  V1_PROFILE,
  V2_PROFILE,
  frameRenderSamples,
  renderFrameInto,
  totalSeconds,
  type ModemProfile,
} from './modem.ts';
import {
  MAX_FILE_SIZE,
  VERSION_2,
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
  profile: ModemProfile;
};

export type PrepareResult = { ok: true; prepared: Prepared } | { ok: false; reason: string };

async function compress(bytes: Uint8Array): Promise<Uint8Array | null> {
  if (typeof CompressionStream === 'undefined' || bytes.length < 64) return null;
  const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new CompressionStream('gzip'));
  const packed = new Uint8Array(await new Response(stream).arrayBuffer());
  // Only pay for compression when it saves more than the framing it adds.
  return packed.length + 16 < bytes.length ? packed : null;
}

export async function prepareFile(file: File, version: number = VERSION_2): Promise<PrepareResult> {
  if (file.size > MAX_FILE_SIZE) {
    return { ok: false, reason: `${file.name} is ${file.size} bytes; the limit is ${MAX_FILE_SIZE}.` };
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.length > MAX_FILE_SIZE) {
    return { ok: false, reason: `File changed while reading; over ${MAX_FILE_SIZE} bytes.` };
  }
  const packed = version === VERSION_2 ? await compress(bytes) : null;
  const payload = packed ?? bytes;
  const meta: Metadata = {
    fileSize: bytes.length,
    sha256: await sha256(bytes),
    name: safeName(file.name),
    compressed: packed !== null,
    encodedSize: payload.length,
  };
  const transferId = new Uint32Array(1);
  crypto.getRandomValues(transferId);
  const profile = version === VERSION_2 ? V2_PROFILE : V1_PROFILE;
  const frames = [
    encodeMetadataFrame(transferId[0], meta, version),
    ...encodeDataFrames(transferId[0], payload, version),
  ];
  return {
    ok: true,
    prepared: {
      meta,
      frames,
      transferId: transferId[0],
      seconds: totalSeconds(frames, profile),
      profile,
    },
  };
}

/** Renders frames straight into one buffer, yielding between frames so Stop can cancel. */
export async function renderPrepared(
  prepared: Prepared,
  cancelled: () => boolean,
): Promise<Float32Array | null> {
  let total = 0;
  for (const frame of prepared.frames) total += frameRenderSamples(frame.length, prepared.profile);
  const pcm = new Float32Array(total);
  let pos = 0;
  for (const frame of prepared.frames) {
    if (cancelled()) return null;
    pos += renderFrameInto(pcm, pos, frame, prepared.profile);
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  return cancelled() ? null : pcm;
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

export type Playback = {
  stop: () => void;
};

/** Play a 24 kHz buffer; Web Audio resamples for the output device. */
export function play(
  context: AudioContext,
  pcm: Float32Array,
  onProgress: (elapsed: number) => void,
  onEnded: () => void,
): Playback {
  const buffer = context.createBuffer(1, pcm.length, SAMPLE_RATE);
  buffer.getChannelData(0).set(pcm);
  const node = context.createBufferSource();
  node.buffer = buffer;
  node.connect(context.destination);
  const startedAt = context.currentTime;
  const timer = setInterval(() => onProgress(context.currentTime - startedAt), 200);
  const ended = () => {
    clearInterval(timer);
    onEnded();
  };
  node.onended = ended;
  node.start();
  return {
    stop() {
      clearInterval(timer);
      node.onended = null;
      node.stop();
      node.disconnect();
    },
  };
}
