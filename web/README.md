# Freestyle — web app

A notepad for the music in your head: hold a pad, play the idea, let go, and it loops. Layer more parts on top; everything stays in sync and saves itself.

This is a static site with no build step. Netlify serves this folder (see `../netlify.toml`). On an iPhone, open it in Safari and use **Share → Add to Home Screen** so it runs full-screen and iOS keeps its stored ideas.

## How to use

- **Free loop (default).** No click and no tempo to set. Hold any pad, play your phrase, and let go where it ends. That length becomes the loop. The start and end snap to the nearest hit (within about 0.1 s), so a late press or an early release doesn't leave a gap at the seam.
- **Layer.** Hold another pad while the loop plays. Each layer is placed where you actually played it, corrected for the phone's audio delay.
- **Tap** a pad with a recording to mute it. Hold it to add more to that part (overdub). **Undo** reverses the last recording or clear.
- **Fixed loop (1/2/4/8 bars).** Set this in Setup. It uses a click, a one-bar count-in, and tap tempo on the circle.
- **Sounds** (the slider icon on each pad) turn mouth sounds into instruments:
  - **Drum kit / Perc kit:** beatbox in. Each hit is detected and classed as a kick (“b”), snare (“k/pf”) or hat (“ts”), then replaced with a real sample at the same moment.
  - **Bass synth / Synth lead / Pad:** hum in. The pitch is tracked, snapped to the nearest note and played by a synth; the bass plays an octave down.
  - **Vocal, Wash, Lo-fi, Raw:** processing chains for your voice.
  - **Controls on every track:** Voice↔Instrument blend, Space (reverb), Echo (tempo-synced), Tone, Volume and a timing Nudge.
  - **Defaults by pad:** each pad starts on a matching sound (Drums → Drum kit, Bass → Bass synth, Chords → Pad, Melody → Synth lead, and so on).
- **Notes** (pencil icon): a title plus lyrics and notes for each idea. **Ideas** (list icon): every idea you've saved. **Share**: exports the mix as a WAV file.

## How the sync works

Everything runs on a single audio clock (`AudioContext`).

1. Each loop is an `AudioBuffer` of exactly `loopFrames` samples. Every loop starts from the same origin frame, so tracks can't drift apart.
2. The microphone is captured continuously by an `AudioWorklet` (`capture-worklet.js`). Each chunk is stamped with the audio clock's frame number, so the app knows exactly when each sample arrived, measured on the same clock that drives playback.
3. A take is cut out of that buffer by time and shifted back by the **round-trip delay** (speaker → ear → voice → mic → app). The **sync check** measures that delay once: it plays eight clicks through the speaker and times how late the mic hears them.
4. Loop swaps (for a new layer or a fixed free-loop end) happen at an exact sample, at the same playback offset, so they're seamless.
5. The master output uses a zero-latency soft clipper instead of a compressor. A compressor's look-ahead delays playback by a few milliseconds, and every new layer would land that much later than the one before.
6. **Clap-along sync check (works with headphones).** It plays four count-in clicks, then the player claps on the next eight. The median click→clap gap is the shift recorded layers need on that exact setup, Bluetooth delay included.
7. **Auto-align ("lock to the groove").** After each layer, the onsets of the new take are cross-correlated (1 ms resolution, ±90 ms) with everything already playing, or with the click grid in fixed mode. The whole layer is shifted to the best fit when that fit is clearly better. This catches a mis-set delay as well as a player who sits consistently behind or ahead.
8. **Effects add no latency.** Effects are rendered offline, once per change. The heavy JavaScript (hit detection, pitch tracking, synthesis) runs in a Web Worker, and the EQ, reverb and echo run in an OfflineAudioContext that renders several loop cycles and keeps the last one, so tails wrap around the seam. The processed buffer swaps in on an exact sample.

Tested with the loopback rig:

- Auto-align corrected a delay setting that was 40 ms wrong; hits landed within 0.02 ms.
- The clap check measured 112 ms for a 100 ms path plus a simulated 12 ms human lag.
- Hummed A3–B3–C4–G3, 30 cents sharp, came out as exactly those notes on the lead (and an octave down on the bass).
- Synthetic beatbox hits were classed correctly 8 out of 8 times, with sample onsets within 0.1 ms.

Measured in a headless test with an artificial 123 ms "speaker-to-mic" delay:

- The sync check measured exactly 123 ms.
- Layers landed within 1–2 samples (under 0.05 ms) of where they were played.
- A playback loop recorded into a new layer came back at the same spot, so errors don't build up from layer to layer.
- Across 12 trials with presses 40 ms early to 96 ms late and releases 52 ms early to 95 ms late, free loops snapped to the exact hit-to-hit length every time.

## Known limits

- **Headphones are effectively required.** On the speaker, the mic hears the click and the loop and records them into new layers. Wired headphones are best. With Bluetooth, run the clap check while they're connected.
- **Drum detection is tuned on synthetic beatbox.** Real voices vary. If hits come out as the wrong drum, the sheet shows what it heard, and the blend slider lets your own voice through.
- **iOS stops web audio when the screen locks or the app goes to the background.** Freestyle stops the transport and saves. A screen wake lock keeps the screen on while a loop is playing.
- **Storage.** Ideas are stored on the device in IndexedDB. Use Share to keep a copy anywhere else.

## Files

| File | Role |
| --- | --- |
| `engine.js` | Audio engine: clock, capture, latency, loops, free-loop snapping, auto-align, calibration, mixdown |
| `dsp-core.js` | Pure DSP: onsets, drum classification and kits, pitch tracking, synths, compressor, IR, groove alignment |
| `dsp-worker.js` | Runs `dsp-core` off the main thread |
| `fx.js` | Offline render: worker step + Web Audio chain (EQ, drive, reverb, echo) |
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
