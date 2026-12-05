# Freestyle — web app

A notepad for the music in your head: hold a pad, play the idea, let go, and it loops. Layer more parts on top; everything stays in sync and saves itself.

This is a static site with no build step. Netlify serves this folder (see `../netlify.toml`). On an iPhone, open it in Safari and use **Share → Add to Home Screen** so it runs full-screen and iOS keeps its stored ideas.

## How to use

- **Free loop (default).** No click and no tempo to set. Hold any pad, play your phrase, and let go where it ends. That length becomes the loop. The start and end snap to the nearest hit (within about 0.1 s), so a late press or an early release doesn't leave a gap at the seam.
- **Layer.** Hold another pad while the loop plays. Each layer is placed where you actually played it, corrected for the phone's audio delay.
- **Tap** a pad with a recording to mute it. Hold it to add more to that part (overdub). **Undo** reverses the last recording or clear.
- **Fixed loop (1/2/4/8 bars).** Set this in Setup. It uses a click, a one-bar count-in, and tap tempo on the circle.
- **Notes** (pencil icon): a title plus lyrics and notes for each idea. **Ideas** (list icon): every idea you've saved. **Share**: exports the mix as a WAV file.

## How the sync works

Everything runs on a single audio clock (`AudioContext`).

1. Each loop is an `AudioBuffer` of exactly `loopFrames` samples. Every loop starts from the same origin frame, so tracks can't drift apart.
2. The microphone is captured continuously by an `AudioWorklet` (`capture-worklet.js`). Each chunk is stamped with the audio clock's frame number, so the app knows exactly when each sample arrived, measured on the same clock that drives playback.
3. A take is cut out of that buffer by time and shifted back by the **round-trip delay** (speaker → ear → voice → mic → app). The **sync check** measures that delay once: it plays eight clicks through the speaker and times how late the mic hears them.
4. Loop swaps (for a new layer or a fixed free-loop end) happen at an exact sample, at the same playback offset, so they're seamless.
5. The master output uses a zero-latency soft clipper instead of a compressor. A compressor's look-ahead delays playback by a few milliseconds, and every new layer would land that much later than the one before.

Measured in a headless test with an artificial 123 ms "speaker-to-mic" delay:

- The sync check measured exactly 123 ms.
- Layers landed within 1–2 samples (under 0.05 ms) of where they were played.
- A playback loop recorded into a new layer came back at the same spot, so errors don't build up from layer to layer.
- Across 12 trials with presses 40 ms early to 96 ms late and releases 52 ms early to 95 ms late, free loops snapped to the exact hit-to-hit length every time.

## Known limits

- **Headphones and bleed.** On the speaker, the mic hears the loop and records it into new layers. It stays in time, but it piles up. Wired headphones avoid this. Bluetooth headphones add 150–250 ms of delay, so run the sync check again or nudge **Delay correction**.
- **The sync check needs the speaker.** Run it once per phone without headphones.
- **iOS stops web audio when the screen locks or the app goes to the background.** Freestyle stops the transport and saves. A screen wake lock keeps the screen on while a loop is playing.
- **Storage.** Ideas are stored on the device in IndexedDB. Use Share to keep a copy anywhere else.

## Files

| File | Role |
| --- | --- |
| `engine.js` | Audio engine: clock, capture, latency, loops, free-loop snapping, calibration, mixdown |
| `capture-worklet.js` | Audio-thread mic capture, stamped with frame numbers |
| `app.js` | UI: pads, pulse view, sheets, ideas library, autosave |
| `store.js` | IndexedDB library (metadata and audio kept separately) |
| `wav.js` | WAV export |
| `sw.js`, `manifest.webmanifest`, `icons/` | Installable app, works offline |

## Develop and test

```sh
cd web && python3 -m http.server 8765
# open http://localhost:8765
```

`?loopback=123` swaps the microphone for the app's own output delayed by 123 ms. That's a test rig: timing can be checked exactly in a desktop browser with no hardware. `window.freestyle` exposes the engine.
