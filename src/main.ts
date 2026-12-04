// Send/Receive controls, status, and save action.
import './style.css';
import { Receiver, type ReceiveStatus, type ReceiveUpdate } from './receiver.ts';
import { prepareFile, play, renderPrepared, wavBlob, type Playback, type Prepared } from './sender.ts';
import { SAMPLE_RATE } from './modem.ts';

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

const tabSend = $<HTMLButtonElement>('tab-send');
const tabReceive = $<HTMLButtonElement>('tab-receive');
const sendPanel = $<HTMLElement>('send-panel');
const receivePanel = $<HTMLElement>('receive-panel');
const fileInput = $<HTMLInputElement>('file');
const sendInfo = $<HTMLElement>('send-info');
const playButton = $<HTMLButtonElement>('play');
const downloadAudio = $<HTMLButtonElement>('download-audio');
const stopSend = $<HTMLButtonElement>('stop-send');
const sendStatus = $<HTMLElement>('send-status');
const listenButton = $<HTMLButtonElement>('listen');
const stopListen = $<HTMLButtonElement>('stop-listen');
const receiveStatus = $<HTMLElement>('receive-status');
const receiveInfo = $<HTMLElement>('receive-info');
const meter = $<HTMLElement>('meter-fill');
const saveLink = $<HTMLAnchorElement>('save');
const clearButton = $<HTMLButtonElement>('clear');
const v1Toggle = $<HTMLInputElement>('v1-compatible');

let prepared: Prepared | null = null;
let playback: Playback | null = null;
let context: AudioContext | null = null;
let playing = false;
let downloading = false;
let savedUrl: string | null = null;
const receiver = new Receiver(showResult);

const gameWindow = document.querySelector<HTMLElement>('.window');
if (gameWindow) {
  gameWindow.addEventListener('pointermove', (event) => {
    if (event.pointerType === 'touch' || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const bounds = gameWindow.getBoundingClientRect();
    const x = (event.clientX - bounds.left) / bounds.width - 0.5;
    const y = (event.clientY - bounds.top) / bounds.height - 0.5;
    gameWindow.style.setProperty('--tilt-x', `${-y * 5}deg`);
    gameWindow.style.setProperty('--tilt-y', `${x * 5}deg`);
  });
  gameWindow.addEventListener('pointerleave', () => {
    gameWindow.style.setProperty('--tilt-x', '0deg');
    gameWindow.style.setProperty('--tilt-y', '0deg');
  });
}

function formatSeconds(seconds: number): string {
  const text = seconds >= 60 ? `${Math.floor(seconds / 60)}:${String(Math.round(seconds % 60)).padStart(2, '0')}` : `${Math.round(seconds)} s`;
  return text;
}

function formatBytes(bytes: number): string {
  return bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KiB`;
}

function showMode(send: boolean): void {
  if (send) receiver.stop();
  else stopPlayback();
  tabSend.setAttribute('aria-selected', String(send));
  tabReceive.setAttribute('aria-selected', String(!send));
  sendPanel.hidden = !send;
  receivePanel.hidden = send;
}

tabSend.addEventListener('click', () => showMode(true));
tabReceive.addEventListener('click', () => showMode(false));
v1Toggle.addEventListener('change', () => fileInput.dispatchEvent(new Event('change')));

fileInput.addEventListener('change', async () => {
  stopPlayback();
  downloading = false;
  prepared = null;
  playButton.disabled = true;
  downloadAudio.disabled = true;
  const file = fileInput.files?.[0];
  if (!file) {
    sendInfo.textContent = 'No file selected.';
    return;
  }
  sendInfo.textContent = 'Reading file…';
  const result = await prepareFile(file, v1Toggle.checked ? 1 : 2);
  if (!result.ok) {
    sendInfo.textContent = result.reason;
    return;
  }
  prepared = result.prepared;
  sendInfo.textContent = `${prepared.meta.name} · ${formatBytes(prepared.meta.fileSize)} · about ${formatSeconds(prepared.seconds)} of tones`;
  playButton.disabled = false;
  downloadAudio.disabled = false;
  sendStatus.textContent = '';
});

playButton.addEventListener('click', async () => {
  if (!prepared) return;
  stopPlayback();
  if (!context) context = new AudioContext();
  await context.resume();
  playing = true;
  sendPanel.dataset.active = 'true';
  playButton.disabled = true;
  stopSend.disabled = false;
  sendStatus.textContent = 'Preparing tones…';
  const selection = prepared;
  const pcm = await renderPrepared(selection, () => !playing);
  if (!pcm) return;
  sendStatus.textContent = 'Playing tones…';
  playback = play(
    context,
    pcm,
    (elapsed) => {
      sendStatus.textContent = `Playing tones… ${formatSeconds(elapsed)} of ${formatSeconds(selection.seconds)}`;
    },
    () => {
      sendStatus.textContent = 'Playback finished. The receiver reports whether the file arrived.';
      finishPlayback();
    },
  );
});

downloadAudio.addEventListener('click', async () => {
  if (!prepared) return;
  stopPlayback();
  downloading = true;
  downloadAudio.disabled = true;
  sendStatus.textContent = 'Rendering audio…';
  const selection = prepared;
  const pcm = await renderPrepared(selection, () => !downloading);
  if (!pcm) {
    downloadAudio.disabled = !prepared;
    return;
  }
  const url = URL.createObjectURL(wavBlob(pcm, SAMPLE_RATE));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `${selection.meta.name}.wav`;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url));
  sendStatus.textContent = 'Audio downloaded. Play it on the receiving device, or decode it there from the file.';
  downloading = false;
  downloadAudio.disabled = !prepared;
});

function finishPlayback(): void {
  playing = false;
  delete sendPanel.dataset.active;
  playback = null;
  stopSend.disabled = true;
  playButton.disabled = !prepared;
}

function stopPlayback(): void {
  playing = false;
  delete sendPanel.dataset.active;
  playback?.stop();
  playback = null;
  stopSend.disabled = true;
  playButton.disabled = !prepared;
  if (sendStatus.textContent?.startsWith('Playing')) sendStatus.textContent = 'Stopped.';
}

stopSend.addEventListener('click', stopPlayback);

listenButton.addEventListener('click', async () => {
  listenButton.disabled = true;
  stopListen.disabled = false;
  setMeter(0);
  await receiver.start();
  listenButton.disabled = receiver.status === 'listening' || receiver.status === 'starting';
  if (receiver.status !== 'listening') stopListen.disabled = true;
});

stopListen.addEventListener('click', () => receiver.stop());

const audioFileInput = $<HTMLInputElement>('audio-file');
audioFileInput.addEventListener('change', () => {
  const file = audioFileInput.files?.[0];
  audioFileInput.value = '';
  if (file) void receiver.decodeAudioFile(file);
});

receiver.onChange((update: ReceiveUpdate) => {
  setReceiveStatus(update);
  listenButton.disabled = update.status === 'listening' || update.status === 'starting';
  stopListen.disabled = !(update.status === 'listening' || update.status === 'waiting' || update.status === 'starting');
});

function setReceiveStatus(update: ReceiveUpdate): void {
  const session = receiver.collector.session;
  const active = update.status === 'starting' || update.status === 'listening' || update.status === 'waiting' || update.status === 'verifying';
  if (active) receivePanel.dataset.active = 'true';
  else delete receivePanel.dataset.active;
  receiveStatus.textContent = update.message;
  receiveStatus.dataset.tone = statusTones[update.status];
  const progress = session
    ? session.metadata.compressed
      ? `${session.receivedChunks} of ${session.expectedChunks} chunks`
      : `${session.receivedBytes} of ${session.metadata.fileSize} bytes`
    : '';
  receiveInfo.textContent = session ? `${session.metadata.name} · ${progress} verified` : '';
  if (session && update.status === 'listening' && session.receivedChunks === 0) {
    receiveInfo.textContent = `${session.metadata.name} · waiting for first chunk`;
  }
  setMeter(update.rms);
  if (update.status === 'waiting' && session) {
    receiveInfo.textContent = `${session.metadata.name} · ${session.receivedChunks} of ${session.expectedChunks} chunks. Play again on the sender.`;
  }
  if (update.status === 'idle' && !session) {
    receiveInfo.textContent = '';
    hideResult();
  }
}

function setMeter(rms: number): void {
  const level = Math.min(1, rms / 0.2);
  meter.style.width = `${Math.round(level * 100)}%`;
}

function showResult(bytes: Uint8Array): void {
  const session = receiver.collector.session;
  if (!session) return;
  hideResult();
  const blob = new Blob([bytes as BlobPart], { type: 'application/octet-stream' });
  savedUrl = URL.createObjectURL(blob);
  saveLink.href = savedUrl;
  saveLink.download = session.metadata.name;
  saveLink.hidden = false;
  clearButton.hidden = false;
}

function hideResult(): void {
  if (savedUrl) URL.revokeObjectURL(savedUrl);
  savedUrl = null;
  saveLink.hidden = true;
  clearButton.hidden = true;
}

clearButton.addEventListener('click', () => {
  receiver.clear();
  hideResult();
  receiveStatus.textContent = 'Cleared. Start listening to receive another file.';
});

setInterval(() => receiver.checkReplay(), 1000);

// Interruptions release the mic and playback; the session keeps verified chunks.
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    stopPlayback();
    receiver.stop();
  }
});
window.addEventListener('pagehide', () => {
  stopPlayback();
  receiver.stop();
});

const offlineBadge = $<HTMLElement>('offline');

// Precache finishes in the background; only claim offline use once a worker controls the page.
async function showOfflineReady(): Promise<void> {
  if (!import.meta.env.PROD || !('serviceWorker' in navigator)) return;
  const registration = await navigator.serviceWorker.ready;
  if (registration.active?.state === 'activated') offlineBadge.hidden = false;
}
void showOfflineReady();

const statusTones: Record<ReceiveStatus, string> = {
  idle: '',
  starting: 'warn',
  listening: 'ok',
  waiting: 'warn',
  verifying: 'warn',
  verified: 'ok',
  mismatch: 'bad',
  error: 'bad',
};

// Win95 panel/status class names drive the themed active states.
sendPanel.classList.add('panel');
receivePanel.classList.add('panel');
