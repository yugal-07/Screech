# Screech — Implementation Plan

Screech turns a file into audible tones. One device plays them through its speaker; another listens through its microphone and saves a byte-for-byte copy. The transfer works with Wi-Fi, Bluetooth, and cellular data turned off.

## 1. First release

| Decision | V1 behavior |
| --- | --- |
| Files | Any file type, from 0 bytes to 4 KiB (4,096 bytes). Preserve file bytes and the basename where it fits. |
| Devices | Two devices, one speaker and one microphone, in a reasonably quiet room. Start at 20–50 cm apart. |
| Speed | Estimated playback: 53–57 seconds for 1 KiB and 3:19–3:23 for 4 KiB. Show the estimate before playing. |
| Recovery | The receiver keeps verified chunks. The sender can replay the same transmission to fill gaps. |
| Delivery | A static website with an offline cache, plus a copyable build for devices that never go online. |

The size cap keeps playback to a few minutes while the modem is being proven on real hardware. Leave automatic acknowledgments, larger files, and faster modes for a later release. The tones carry the unencrypted filename and contents; anyone within earshot who records them can decode them.

### User flow

1. Open Screech on both devices. On the receiving device, choose **Receive → Start listening** and grant mic access. Show **Listening** once capture and decoding are ready.
2. On the sending device, choose **Send**, select a file, and review its name, size, and estimated play time. Start at low speaker volume, with the devices close together and both screens awake, then tap **Play tones**.
3. Show playback progress on the sender and verified bytes or chunks on the receiver. At the end of playback, the sender shows **Playback finished**; only the receiver can report a successful transfer.
4. If chunks are missing, leave the receiver listening or resume it, then tap **Play again** on the sender. Progress carries over while the receiver tab stays open.
5. When all chunks arrive, the receiver stops the mic and checks the reconstructed file. If it passes, **Save file** becomes available. **Clear transfer** discards collected data and lets the receiver accept another file.

## 2. App structure

Use Vite with vanilla TypeScript, plain HTML/CSS, Web Audio, and a Web Worker. Use Vitest for protocol and modem tests and `vite-plugin-pwa` to generate the production service worker and app manifest. Ship everything in `dist/` with local assets. No backend, accounts, telemetry, or external runtime dependencies.

```text
index.html
public/icons/          # Local PWA icons
src/
  main.ts              # Send/Receive controls, status, and save action
  style.css
  protocol.ts          # Frame encoding, validation, and file reassembly
  modem.ts             # PCM encoding and streaming tone decoding; no DOM APIs
  sender.ts            # File preparation and Web Audio playback
  receiver.ts          # Microphone lifecycle and receive-session state
  capture.worklet.js   # Batches mono microphone samples
  decode.worker.ts     # Runs the modem and emits validated frames
tests/
  protocol.test.ts
  modem.test.ts
vite.config.ts          # Service worker and web manifest configuration
```

Scaffold with `npm create vite@latest . -- --template vanilla-ts` using a supported Node LTS; keep this plan if the scaffold asks what to do with existing files. Run `npm install -D vite-plugin-pwa vitest`, set `npm test` to `vitest run`, and commit the lockfile. Use `npm run dev` for localhost development and `npm run build` for type-checking and producing the static release.

## 3. Wire protocol v1

Put constants and byte parsing in `protocol.ts` so the sender, receiver, and tests agree. Multibyte integers use big-endian order. A transmission is two identical metadata frames followed by the data frames in ascending chunk order. Each frame has its own audio synchronization. There is no end marker: the file size determines the expected chunks.

### Frame body

| Offset | Field | Encoding and rules |
| --- | --- | --- |
| 0 | Version | `u8`, always `1`. |
| 1 | Kind | `u8`: `0` = metadata, `1` = data. Reject other values. |
| 2–5 | Transfer ID | Random `u32` from `crypto.getRandomValues()`; created once per file selection and reused on replay. |
| 6–7 | Chunk index | `u16`: `0` for metadata; zero-based and at most `63` for data. |
| 8 | Payload length `L` | `u8`: 38–101 for metadata; 1–64 for data. |
| 9 through `8 + L` | Payload | Metadata or file bytes as described below. |
| `9 + L` through `12 + L` | CRC-32 | `u32`, CRC-32/ISO-HDLC of the 9-byte header and `L` payload bytes. Reflected polynomial `0xEDB88320`, initial value and final XOR `0xFFFFFFFF`; `123456789` gives `0xCBF43926`. |

**Metadata payload:** `fileSize:u32 | sha256:32 bytes | nameLength:u8 | nameUtf8:nameLength bytes`. Hash the original file bytes with `crypto.subtle.digest('SHA-256', bytes)`. Use a safe basename of 1–64 UTF-8 bytes, truncating only at a complete character. Check `fileSize <= 4096`, `1 <= nameLength <= 64`, exact payload length (`37 + nameLength`), and strict UTF-8 decoding before accepting the metadata.

**Data payload:** Up to 64 consecutive file bytes. For a file of `fileSize` bytes, expect `ceil(fileSize / 64)` chunks; chunk `i` must contain `min(64, fileSize - 64 × i)` bytes. Check that the index is within the expected chunk count first. An empty file has no data frames and verifies from metadata alone.

### Receive and replay rules

- Reject malformed headers or lengths before buffering a payload. Check CRC before passing a frame to the receive session. Start a session only on valid metadata; ignore data arriving before it.
- Hold one session at a time and bind it to the transfer ID and metadata. Repeated matching metadata is a no-op. Ignore other IDs and conflicting metadata until the user clears the session.
- Keep the first valid chunk at each index. Duplicates cannot overwrite data or advance progress. **Stop listening** releases the mic and preserves these chunks in the tab so a replay can complete the transfer. Reloading either tab loses its current session.
- Once all expected bytes are in place, enter **Verifying** once, release the mic, and hash the reconstructed file. If SHA-256 matches, enable saving. On a mismatch, expose no file, clear the failed session, and ask the user to start listening and replay. CRC-32 and SHA-256 detect corruption; neither verifies who sent the file.

### Reference bytes for `a.txt` containing `abc`

Transfer ID `0x12345678`, including CRC bytes. The metadata body is sent twice. Audio guard, sync, and timing symbols are added separately.

```text
Metadata:
01 00 12 34 56 78 00 00 2a 00 00 00 03 ba 78 16 bf 8f 01 cf ea
41 41 40 de 5d ae 22 23 b0 03 61 a3 96 17 7a 9c b4 10 ff 61 f2
00 15 ad 05 61 2e 74 78 74 85 15 50 e3

Data:
01 01 12 34 56 78 00 00 03 61 62 63 e5 66 c6 f8
```

## 4. Audio modem

### Transmit format

Use four-frequency shift keying (4-FSK): each symbol is an 8 ms tone carrying two bits. Write each byte as four symbols, most-significant pair first.

| Bit pair | Symbol | Frequency |
| --- | --- | --- |
| `00` | `0` | 1,250 Hz |
| `01` | `1` | 1,625 Hz |
| `10` | `2` | 2,000 Hz |
| `11` | `3` | 2,375 Hz |

For each frame, in order:

1. **Guard:** 64 ms of silence.
2. **Training:** 32 symbols, alternating `0, 3` and starting with `0`.
3. **Sync:** The four bytes `D3 91 C5 A7`, mapped to 16 symbols.
4. **Body:** Header, payload, and CRC, mapped to tone symbols. After each 16 body bytes, insert the four timing symbols `3, 0, 3, 0` if more body bytes follow. Timing symbols are excluded from body length and CRC.

Render a mono sine wave at 24,000 samples/s (192 samples per symbol), keeping phase continuous within the frame and applying a 1 ms fade at the start and end. Begin with a conservative gain, e.g. a peak sample amplitude of `0.2`. Let Web Audio resample for the playback device. For `B = 13 + L` body bytes, the frame lasts `0.448 + 0.032 × (B + floor((B - 1) / 16))` seconds. Sum frames for the estimate and size the output buffer from the same symbol counts.

### Decode from microphone samples

Run the decoder in the worker at the capture `AudioContext.sampleRate`. Use sample indices for timing rather than message arrival times. At 44.1 kHz, round each window's absolute position so that repeated rounding does not accumulate drift.

1. **Measure tones.** Every 1 ms, score the four frequencies in a centered 6 ms Hann-windowed slice using Goertzel. Precompute `c = 2 × cos(2πf / sampleRate)` per frequency; after the recurrence `s = sample + c × previous - previous2`, power is `previous² + previous2² - c × previous × previous2` using the final two states. Keep the powers and RMS for scoring; discard raw samples once their windows are processed.
2. **Find a frame.** At each hop, check the preceding training and sync windows spaced eight hops apart. Require at least 28 of 32 confident training matches and all 16 confident sync matches. Start with RMS above `0.002` in normalized PCM and a winning tone with at least twice the runner-up power as the confidence gate. Compare matching candidates over one symbol period and pick the one with the highest mean of `expected-tone power / total tone power` across the known symbols. Tune the confidence thresholds on real devices before release.
3. **Read bytes.** From the last sync symbol's center, step 8 ms for each symbol, taking the strongest tone and packing four pairs per byte. Read the fixed header first to bound the body. At each timing sequence, compare its expected tones at offsets of −2, −1, 0, +1, and +2 ms. Apply the best confident offset to the timing of subsequent symbols; prefer zero on ties and keep the old phase if the timing sequence is unclear.
4. **Validate and resync.** Emit only complete frames with a valid header and CRC. After a valid frame, scan from its end. After an invalid frame, resume just past the failed sync candidate's phase-search window. Retain about five seconds of tone scores so a bad length cannot hide a following frame that was already captured. On a sample gap, discard the unfinished frame and look for a fresh sync.

## 5. Browser integration

**Send:** Check `File.size` before reading the file. On **Play tones**, create or resume the `AudioContext` directly from the button gesture, then read and hash the file, build the frames, and render them into one mono `AudioBuffer` at 24 kHz. The 4 KiB cap bounds that buffer to about 20 MB. Yield between frames while preparing so **Stop** can cancel. Use an `AudioBufferSourceNode` for continuous playback and `AudioContext.currentTime` for progress. **Play again** uses a fresh source node and the same selected bytes and transfer ID. A new file selection invalidates the old preparation.

**Receive:** From **Start listening**, create/resume the `AudioContext` and request `navigator.mediaDevices.getUserMedia()` with audio only. Prefer mono and request `echoCancellation`, `noiseSuppression`, and `autoGainControl` off as ideal constraints; some devices may still process the signal. Connect the stream to a mono `AudioWorkletNode` with muted output connected to the destination, so the graph runs without playing the mic back. Load the standalone worklet via `audioWorklet.addModule()` with a Vite `?url&no-inline` import. Instantiate the decoder with `new Worker(new URL('./decode.worker.ts', import.meta.url), { type: 'module' })`.

Pass a `MessageChannel` port to the worklet and its peer to the worker. Send roughly 20 ms of mono PCM per transferable batch with its starting sample index. Recycle a fixed pool of buffers (e.g. 16); if the pool is exhausted, discard samples and let the worker detect the gap by sample index. The worker posts validated frames and occasional signal readings for a mic level indicator. `receiver.ts` owns file reassembly and verification so chunks survive a stop/start of the worker. After seven seconds without a matching valid frame during an incomplete transfer, show **Waiting for replay** while listening.

**Stop and recover:** Keep one audio operation active per tab. On stop, mode change, completion, failure, or a background/interruption event during active audio, stop the playback source or all mic tracks and close the relevant audio context, ports, and worker. Ignore late results from canceled operations and stop any tracks from a late permission grant. Tie final hash verification to the collected file so clearing it mid-check cannot restore a result, and releasing the mic for verification does not cancel the check. For denied permission, missing/busy mic, insecure origin, or audio initialization failure, show the specific cause and how to retry.

**Save and display:** Form an `application/octet-stream` Blob only after verification. Use a download link from **Save file**; revoke its object URL when the result is cleared or replaced. Strip path separators and control characters from suggested names, replace unsafe or empty basenames with `screech-file`, and render incoming text with `textContent`. Never render transferred contents as web content. Keep bytes and mic samples in memory; cache only the application assets. Use labeled controls, a keyboard-accessible stop action, and brief `aria-live` status messages for significant changes.

## 6. Offline delivery

Browser mic capture requires permission and a secure context. Serve the app on HTTPS or on the **same device's loopback address**. Ordinary HTTP to another device's LAN address is not the setup for mic capture. Use the built app over one of these paths:

### Hosted setup, offline transfers

- Deploy `dist/` at the root of an HTTPS static host. Generate a manifest (`Screech`, start URL `/`, standalone display, local 192 px and 512 px icons) and production service worker using `vite-plugin-pwa` with `generateSW`.
- Precache `index.html`, CSS, JavaScript, the worklet, worker, manifest, and icons. Include these asset types in Workbox `globPatterns` and check the built precache list includes the separate worklet and worker. Let updates wait until open Screech tabs are closed; avoid automatic reloads.
- Load Screech once on each device. Show **Ready offline** once precaching has succeeded and an active service worker controls the page. If needed, reopen once after initial setup. No internet access is needed after that unless site data or the offline cache is cleared. Browser installation to the home screen is optional; validate offline use in a normal tab as well.

### Setup on devices that never go online

Copy the built `dist/` folder by USB or other removable storage to **each** device. Each device needs a supported browser and a local static server. For example, with Python 3 already installed on each computer, run this from the parent folder of `dist/`:

```sh
python3 -m http.server 4173 --bind 127.0.0.1 --directory dist
```

Open `http://127.0.0.1:4173/` on that same device. Keep the server running during use. The loopback traffic loads only the app; the file crosses between devices by sound. This setup works without Node or npm on those devices. Phones without an available local server need the hosted preload path or a device-specific offline installation method. Opening `index.html` directly from disk is not a supported setup for the built app.

## 7. Build order and verification

| Step | Deliverable | Exit check |
| --- | --- | --- |
| 1. Frame and collect | Wire codec, CRC and SHA-256, bounded reassembly | Reference bytes match; a file with a short final chunk and an empty file both round-trip. |
| 2. Modulate and decode | PCM renderer and streaming decoder | Generated tones decode with arbitrary input chunking, at 44.1 kHz and 48 kHz capture rates. A bad frame does not prevent the next one from decoding. |
| 3. Prove the hardware path | Minimal Send/Receive controls, live capture, playback, Stop, verified Save | Send `a.txt` between two real devices. Adjust levels and sync detection before refining the UI. |
| 4. Complete transfer controls | Progress, replay, permission and interruption handling, safe download | Lose part of a pass, replay, and recover with only the missing chunks advancing progress. Repeat stop/start without leaving the mic active. |
| 5. Release the offline build | Static packaging, PWA cache, and loopback setup | Do a cold offline launch and transfer. Also provision two computers from the static bundle with radios off and repeat without using a remote host. |

### Automated checks

- **Protocol:** Reference bytes; payloads spanning all byte values; boundary sizes 0, 1, 64, 65, 4,096, and rejected 4,097 bytes. Reject corrupted CRCs, unsupported versions, truncated headers, invalid lengths and UTF-8, out-of-range indices, foreign transfers, and file hash mismatches. Verify reordered and duplicate chunks and filenames with multibyte characters at the byte limit.
- **Audio:** Decode the same frames with arbitrary starting offsets and batch boundaries. Test seeded noise at 20 dB signal-to-noise ratio, attenuation to a tenth of the original amplitude, a 15 ms echo at a tenth of the direct signal, and relative clock drift of ±1,000 ppm. Corrupt one frame, verify recovery at the next sync, then verify a full replay fills the missing chunk. Silence and speech fixtures should produce no accepted file.
- **Cancellation:** Stub the mic permission promise, stop before it resolves, and verify late tracks are stopped. Clear a session while hashing and verify the stale result cannot enable saving.

### Browser integration checks

- Exercise permission denial, mic interruption, tab backgrounding, replay after a partial pass, and explicit save.
- Reload the production build offline before ever starting the receiver. Run both roles so missing worker or worklet assets are caught. Verify the app initiates no requests to external services during transfers.

### Release targets on real devices

- Start with desktop Chromium and Android Chrome. Test Firefox and Safari separately before claiming support, including mic access and Save on iOS Safari in both a tab and installed mode if offered.
- In a quiet room at 20–50 cm, target at least 9 of 10 first-pass successes for a 1 KiB binary file on each supported device pair. Transfer a 4 KiB file and measure its playback time against the estimate. Deliberately block one frame and verify a replay can finish the original session.
- With Wi-Fi, Bluetooth, and cellular data disabled, relaunch both apps and verify the saved file against the source using an independent SHA-256 tool. Check that listening never starts before a user action and that both devices release audio resources after Stop or completion.

Treat the rates, range, and browser list as targets until measured. Record the device pairs, browsers, distance, and retry count used for release validation.

## References

- [MDN: `getUserMedia()` and microphone permissions](https://developer.mozilla.org/en-US/docs/Web/API/MediaDevices/getUserMedia)
- [MDN: Secure contexts and loopback origins](https://developer.mozilla.org/en-US/docs/Web/Security/Defenses/Secure_Contexts)
- [MDN: `AudioWorklet`](https://developer.mozilla.org/en-US/docs/Web/API/AudioWorklet)
- [Vite PWA: Service worker precaching](https://vite-pwa-org.netlify.app/guide/service-worker-precache)
