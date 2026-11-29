# Screech

Two devices. One file. A whole lot of beeps.

Screech sends small files between devices using sound. No Wi-Fi, no Bluetooth, no cloud — just audio doing its thing.

**[Open the app](https://yugal-07.github.io/Screech/)**

## How to use

1. Open Screech on two devices.
2. **Send:** pick a file , press `[ PLAY ]`, or save a WAV with `[ WAV ]`.
3. **Receive:** press `[ LISTEN ]`, or decode a WAV from the sender.
4. When the file passes the check, hit `[ SAVE ]`.

Tips:

- Keep devices about 20–50 cm apart.
- Keep speaker volume low and screens awake.
- Microphone access needs HTTPS or `localhost`.

## Run it locally

```sh
git clone https://github.com/yugal-07/Screech
cd Screech
npm install
npm run dev
```


## Nerdy bits

- Files are chunked, CRC-checked, and verified with SHA-256 before saving.
- v2 is the fast default; turn on **v1 compatible** if the other device speaks old Screech.
- Works offline after the app has been loaded once.
