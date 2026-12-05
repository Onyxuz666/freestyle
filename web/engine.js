// Freestyle audio engine.
//
// Sync model: one AudioContext clock drives everything. Loops are AudioBuffers of
// exactly `loopFrames` samples, all started against the same origin frame, so they
// can never drift apart. The microphone is captured continuously by an AudioWorklet
// that stamps each chunk with the audio clock's frame number. A take is cut out of
// that ring buffer by time, shifted back by the measured round-trip latency
// (speaker -> ear -> voice -> mic -> app), and written into the loop at the position
// the singer actually heard. Layer alignment therefore depends on arithmetic and one
// calibrated number, not on when JavaScript happened to run.

import { renderTrack } from './fx.js';
import { defaultFx, soundDefaults, bestLagMs, SOUNDS } from './dsp-core.js';

export const ROLES = ['Drums', 'Bass', 'Chords', 'Melody', 'Vocal', 'Perc', 'Texture', 'FX'];
export const COLORS = ['#c7f878', '#ffb86b', '#a9a1ff', '#ff91ad', '#7fdcff', '#f5e17a', '#8ef0c4', '#ff9b7a'];

const PRE_ROLL = 0.12;   // seconds kept before the press, so a note that starts before the finger isn't clipped
const POST_ROLL = 0.08;  // seconds kept after release, so word endings and decays survive
const FADE = 0.004;      // de-click fade at take edges
const RING_SECONDS = 44; // longest loop is 8 bars of 4/4 at 60 BPM = 32 s
const LATENCY_KEY = 'freestyle.latency.v1';
const SNAP_BEFORE = 0.12; // look this far before press/release for a hit to snap a free loop to
const SNAP_AFTER = 0.08;  // ...and this far after (fingers tend to land late)
const ONSET_LEAD = 0.004; // keep this much before a detected hit so its attack stays intact
const FREE_PRE = 0.03;    // with no hit found, shift the free loop this much earlier (presses land late)

const mod = (a, n) => ((a % n) + n) % n;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

export class Engine extends EventTarget {
  constructor({ loopbackMs = null } = {}) {
    super();
    this.loopbackDelay = loopbackMs == null ? null : loopbackMs / 1000;
    this.bpm = 96;
    this.bars = 2;
    this.beatsPerBar = 4;
    this.free = true;          // Free loop: the first take's length defines the loop
    this.fixedFrames = null;   // loop length in frames once a free loop exists
    this.metronome = false;
    this.countIn = true;
    this.clickLevel = 0.55;
    this.inputBoost = 1.5;
    this.autoAlign = true;     // pull each new layer onto the groove that's already there
    this.renderQueue = Promise.resolve();
    this.clickNodes = [];
    this.tracks = ROLES.map((role, i) => ({
      id: i, role, color: COLORS[i], data: null, env: null, muted: false, volume: 1, src: null, gain: null,
      fx: defaultFx(i), nudge: 0, play: null, rendering: false, info: null, token: 0, timer: 0, aligned: 0,
    }));
    this.playing = false;
    this.originFrame = 0;
    this.take = null;
    this.undoStack = [];
    this.latency = 0.05;
    this.latencySource = 'default';
    this.ready = false;
    this.level = 0;
  }

  // ---------- derived timing ----------
  get origin() { return this.originFrame / this.sr; }
  get beatsPerLoop() { return this.bars * this.beatsPerBar; }
  get loopFrames() {
    if (this.fixedFrames) return this.fixedFrames;
    return Math.round(this.beatsPerLoop * (60 / this.bpm) * this.sr);
  }
  get freeFirstTake() { return this.free && !this.hasContent; }
  get loopDur() { return this.loopFrames / this.sr; }
  get beatDur() { return this.loopDur / this.beatsPerLoop; }
  get hasContent() { return this.tracks.some((t) => t.data); }
  get locked() { return this.hasContent; }

  emit(type, detail = {}) { this.dispatchEvent(new CustomEvent(type, { detail })); }

  // ---------- setup ----------
  // Must be called synchronously inside a user gesture (iOS requirement).
  unlock() {
    const AC = window.AudioContext || window.webkitAudioContext;
    try { if (navigator.audioSession) navigator.audioSession.type = 'play-and-record'; } catch { /* optional API */ }
    this.ctx = new AC({ latencyHint: 'interactive' });
    this.ctx.resume();
    this.sr = this.ctx.sampleRate;
  }

  async init() {
    const ctx = this.ctx;
    await ctx.audioWorklet.addModule(new URL('./capture-worklet.js', import.meta.url));

    // Zero-latency soft clipper instead of a DynamicsCompressor: browser compressors
    // add a few ms of look-ahead delay, which would make loops play late against the
    // click and make every new layer land a little later than the last.
    this.master = ctx.createGain();
    this.master.gain.value = 0.5; // shaper input [-1, 1] represents [-2, 2]
    this.limiter = ctx.createWaveShaper();
    this.limiter.curve = softClipCurve();
    this.limiter.oversample = 'none';
    this.master.connect(this.limiter).connect(ctx.destination);

    this.clickBus = ctx.createGain();
    this.clickBus.gain.value = this.clickLevel;
    this.clickBus.connect(ctx.destination);
    this.probeBus = ctx.createGain();
    this.probeBus.connect(ctx.destination);

    for (const t of this.tracks) {
      t.gain = ctx.createGain();
      t.gain.gain.value = t.muted ? 0 : t.volume;
      t.gain.connect(this.master);
    }

    this.capture = new AudioWorkletNode(ctx, 'freestyle-capture', {
      numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1], channelCount: 1, channelCountMode: 'explicit',
    });
    const sink = ctx.createGain();
    sink.gain.value = 0;
    this.capture.connect(sink).connect(ctx.destination);
    this.ringSize = Math.ceil(this.sr * RING_SECONDS);
    this.ring = new Float32Array(this.ringSize);
    this.ringEnd = 0;
    this.capture.port.onmessage = (e) => this.onChunk(e.data);

    if (this.loopbackDelay != null) {
      // Test rig: the "microphone" hears the app's own output after a known delay.
      const d = ctx.createDelay(1);
      d.delayTime.value = this.loopbackDelay;
      this.limiter.connect(d);
      this.clickBus.connect(d);
      this.probeBus.connect(d);
      d.connect(this.capture);
      this.inputLatencyHint = 0;
    } else {
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1, latency: 0 },
      });
      const track = this.stream.getAudioTracks()[0];
      const s = (track.getSettings && track.getSettings()) || {};
      this.inputLatencyHint = typeof s.latency === 'number' ? s.latency : 0;
      track.addEventListener('ended', () => this.emit('problem', { message: 'The microphone stopped. Tap Start to reconnect.' }));
      ctx.createMediaStreamSource(this.stream).connect(this.capture);
    }

    this.clickHi = this.makeTone(1760, 0.035, 0.9);
    this.clickLo = this.makeTone(1175, 0.03, 0.55);
    this.probe = this.makeTone(2500, 0.012, 1, 0.0015);

    const saved = this.loadLatency();
    if (saved != null) { this.latency = saved; this.latencySource = 'calibrated'; }
    else { this.latency = this.estimateLatency(); this.latencySource = 'estimated'; }

    ctx.addEventListener('statechange', () => this.emit('state'));
    this.ready = true;
    this.emit('change');
  }

  estimateLatency() {
    if (this.loopbackDelay != null) return 0;
    const c = this.ctx;
    const est = (c.outputLatency || 0) + (c.baseLatency || 0) + (this.inputLatencyHint || 0);
    return est > 0.012 ? est : 0.05; // iOS Safari often reports nothing useful; 50 ms is a sane starting guess
  }

  loadLatency() {
    try {
      const v = JSON.parse(localStorage.getItem(LATENCY_KEY));
      if (v && typeof v.s === 'number' && (this.loopbackDelay == null) === !v.test) return v.s;
    } catch { /* storage unavailable */ }
    return null;
  }

  setLatency(seconds, source = 'manual') {
    this.latency = clamp(seconds, 0, 0.6);
    this.latencySource = source;
    try { localStorage.setItem(LATENCY_KEY, JSON.stringify({ s: this.latency, test: this.loopbackDelay != null })); } catch { /* ignore */ }
    this.emit('change');
  }

  makeTone(freq, dur, amp, tau = dur / 4) {
    const n = Math.round(dur * this.sr);
    const b = this.ctx.createBuffer(1, n, this.sr);
    const d = b.getChannelData(0);
    for (let i = 0; i < n; i++) {
      const t = i / this.sr;
      d[i] = amp * Math.sin(2 * Math.PI * freq * t) * Math.exp(-t / tau);
    }
    return b;
  }

  onChunk({ frame, data }) {
    const N = this.ringSize;
    const pos = mod(frame, N);
    const first = Math.min(data.length, N - pos);
    this.ring.set(data.subarray(0, first), pos);
    if (first < data.length) this.ring.set(data.subarray(first), 0);
    this.ringEnd = frame + data.length;
    let peak = 0;
    for (let i = 0; i < data.length; i += 4) { const v = Math.abs(data[i]); if (v > peak) peak = v; }
    this.level = Math.max(peak * this.inputBoost, this.level * 0.85);
  }

  waitForFrame(frame, timeoutMs = 2000) {
    return new Promise((resolve) => {
      const t0 = performance.now();
      const check = () => {
        if (this.ringEnd >= frame || performance.now() - t0 > timeoutMs) resolve(this.ringEnd >= frame);
        else setTimeout(check, 12);
      };
      check();
    });
  }

  // ---------- clocks ----------
  // Context time that was *audible* at a given performance.now()-based timestamp.
  audibleTime(perfTime = performance.now()) {
    const c = this.ctx;
    if (c.getOutputTimestamp) {
      const ts = c.getOutputTimestamp();
      if (ts && ts.contextTime > 0 && ts.performanceTime > 0) {
        const t = ts.contextTime + (perfTime - ts.performanceTime) / 1000;
        if (Math.abs(t - c.currentTime) < 0.5) return t;
      }
    }
    return c.currentTime - (c.outputLatency || c.baseLatency || 0) + (perfTime - performance.now()) / 1000;
  }

  beatTime(g) {
    const B = this.beatsPerLoop;
    const L = this.loopFrames;
    return (this.originFrame + Math.floor(g / B) * L + Math.round((mod(g, B) * L) / B)) / this.sr;
  }

  // Position for drawing: { phase 0..1 within loop, beat index within loop, countIn beats left }
  position() {
    if (!this.playing) return { playing: false, phase: 0, beat: 0, countIn: 0 };
    const t = this.audibleTime();
    const rel = t - this.origin;
    if (rel < 0) {
      return { playing: true, phase: 0, beat: 0, countIn: Math.ceil(-rel / this.beatDur - 1e-6), sinceBeat: mod(rel, this.beatDur) };
    }
    const inLoop = mod(rel, this.loopDur);
    return { playing: true, phase: inLoop / this.loopDur, beat: Math.floor(inLoop / this.beatDur), countIn: 0, sinceBeat: mod(inLoop, this.beatDur), time: t };
  }

  // ---------- transport ----------
  start({ countIn = false } = {}) {
    if (this.playing || !this.ready) return;
    const c = this.ctx;
    if (c.state !== 'running') c.resume();
    const barDur = this.beatDur * this.beatsPerBar;
    const t = c.currentTime + 0.06 + (countIn ? barDur : 0);
    this.originFrame = Math.round(t * this.sr);
    this.playing = true;
    this.nextBeat = countIn ? -this.beatsPerBar : 0;
    for (const tr of this.tracks) if (tr.data) this.startTrack(tr);
    this.tick();
    this.timer = setInterval(() => this.tick(), 20);
    this.emit('change');
  }

  stop() {
    if (!this.playing) return;
    clearInterval(this.timer);
    for (const n of this.clickNodes) { try { n.stop(); } catch { /* ignore */ } }
    this.clickNodes = [];
    for (const tr of this.tracks) { if (tr.src) { try { tr.src.stop(); } catch { /* already stopped */ } tr.src = null; } }
    this.playing = false;
    if (this.take && !this.take.released) this.take = null;
    this.emit('change');
  }

  tick() {
    const now = this.ctx.currentTime;
    // Generous look-ahead so a busy main thread (e.g. a track rendering) never drops a click.
    const horizon = now + 0.45;
    this.clickNodes = this.clickNodes.filter((n) => n.endAt > now);
    for (let t = this.beatTime(this.nextBeat); t < horizon; t = this.beatTime(this.nextBeat)) {
      const g = this.nextBeat++;
      if (t < now) continue;
      const counting = g < 0;
      if (!this.metronome && !counting) continue;
      const s = this.ctx.createBufferSource();
      s.buffer = mod(g, this.beatsPerBar) === 0 ? this.clickHi : this.clickLo;
      s.connect(this.clickBus);
      s.start(t);
      s.endAt = t + s.buffer.duration;
      this.clickNodes.push(s);
    }
  }

  // Swap a track's playing buffer at a sample-exact boundary.
  startTrack(tr) {
    const c = this.ctx;
    const L = this.loopFrames;
    const buf = c.createBuffer(1, L, this.sr);
    const data = tr.play && tr.play.length === L ? tr.play : tr.data;
    buf.copyToChannel(data, 0);
    const src = c.createBufferSource();
    src.buffer = buf;
    src.loop = true;
    src.connect(tr.gain);
    const whenFrame = Math.max(this.originFrame, Math.ceil((c.currentTime + 0.025) * this.sr));
    const when = whenFrame / this.sr;
    src.start(when, mod(whenFrame - this.originFrame, L) / this.sr);
    if (tr.src) { try { tr.src.stop(when); } catch { /* ignore */ } }
    tr.src = src;
  }

  // ---------- recording ----------
  beginTake(i, perfTime) {
    if (!this.ready || this.take) return false;
    const free = this.freeFirstTake;
    if (free) { if (this.playing) this.stop(); }
    else if (!this.playing) this.start({ countIn: this.countIn });
    this.take = { track: i, press: this.audibleTime(perfTime), released: false, free };
    this.emit('change');
    return true;
  }

  cancelTake() {
    if (!this.take) return;
    this.take = null;
    if (!this.hasContent) this.stop();
    this.emit('change');
  }

  async endTake(perfTime) {
    const tk = this.take;
    if (!tk || tk.released) return { ok: false };
    tk.released = true;
    const release = this.audibleTime(perfTime);
    if (tk.free) return this.endFreeTake(tk, release);
    const originFrame = this.originFrame;
    const origin = originFrame / this.sr;
    if (release < origin + 0.05) { this.cancelTake(); return { ok: false, reason: 'countin' }; }

    const L = this.loopFrames;
    const sr = this.sr;
    let start = Math.max(tk.press - PRE_ROLL, origin - this.beatDur); // allow a one-beat pickup before the downbeat
    let end = release + POST_ROLL;
    let trimmed = false;
    if (end - start > this.loopDur) {
      // Too long for one loop. Drop a pickup before the downbeat first, then trim the end.
      if (start < origin - PRE_ROLL) start = origin - PRE_ROLL;
      if (end - start > this.loopDur) { end = start + this.loopDur; trimmed = true; }
    }

    const musStart = Math.round(start * sr);
    const n = Math.round((end - start) * sr);
    const latFrames = Math.round(this.latency * sr);
    const capStart = musStart + latFrames;
    this.emit('change');
    await this.waitForFrame(capStart + n);
    if (this.take !== tk) return { ok: false };

    const tr = this.tracks[tk.track];
    const prev = tr.data;
    let take = new Float32Array(L);
    const fade = Math.max(1, Math.round(FADE * sr));
    const g = this.inputBoost;
    const N = this.ringSize;
    const offset = musStart - originFrame;
    for (let k = 0; k < n; k++) {
      let w = g;
      if (k < fade) w *= k / fade;
      else if (k > n - fade) w *= (n - k) / fade;
      take[mod(offset + k, L)] += this.ring[mod(capStart + k, N)] * w;
    }
    // Beat-match: nudge the whole layer onto the groove that's already playing.
    let alignedMs = 0;
    if (this.autoAlign) {
      const ref = this.grooveReference(tk.track, prev);
      if (ref) {
        const r = bestLagMs(take, ref, sr, 90);
        if (r.lagMs) { take = shiftArr(take, Math.round((r.lagMs * sr) / 1000)); alignedMs = r.lagMs; }
      }
    }
    const out = prev ? prev.slice() : take;
    if (prev) for (let i = 0; i < L; i++) out[i] += take[i];
    this.pushUndo({ track: tk.track, data: prev, muted: tr.muted });
    tr.aligned = alignedMs;
    this.setTrackData(tr, out);
    this.take = null;
    this.emit('change', { edited: true });
    return { ok: true, trimmed, overdub: !!prev, alignedMs };
  }

  // First take in Free mode: the take's length becomes the loop. Both ends are
  // snapped to nearby hits (onsets) so the seam lands on the music, not the finger.
  async endFreeTake(tk, release) {
    const sr = this.sr;
    const c = this.ctx;
    if (release - tk.press < 0.35) { this.take = null; this.emit('change'); return { ok: false, reason: 'short' }; }
    const latFrames = Math.round(this.latency * sr);

    // 1) Snap the start now (that audio is already captured) and start playback at once,
    //    so the loop comes round with no gap after release.
    await this.waitForFrame(Math.round((tk.press + SNAP_AFTER) * sr) + latFrames, 600);
    if (this.take !== tk) return { ok: false };
    let start = tk.press - FREE_PRE;
    let snapped = 'none';
    const s1 = this.findOnset(tk.press - SNAP_BEFORE, tk.press + SNAP_AFTER);
    if (s1 != null) { start = s1 - ONSET_LEAD; snapped = 'start'; }
    const rawLen = release - tk.press;
    let L = Math.round(rawLen * sr);
    const startFrame = Math.round(start * sr);

    this.undoStack = [];
    this.fixedFrames = L;
    this.deriveGrid();
    const tr = this.tracks[tk.track];
    tr.muted = false;
    this.applyGain(tr);
    this.pushUndo({ track: tk.track, data: null, muted: false });
    tr.data = this.cutLoop(startFrame + latFrames, L);
    tr.play = null;
    tr.aligned = 0;
    tr.env = envelope(tr.data, 240);
    this.originFrame = Math.ceil((c.currentTime + 0.035) * sr);
    this.playing = true;
    this.nextBeat = 0;
    this.startTrack(tr);
    clearInterval(this.timer);
    this.tick();
    this.timer = setInterval(() => this.tick(), 20);
    this.take = null;
    this.emit('change', { edited: true });

    // 2) Once the audio around the release has arrived, snap the end to the hit there
    //    and swap in the complete loop. The swap happens inside the first cycle, where
    //    old and new buffers share the same playback offset, so it is seamless.
    // Only search up to the moment the loop itself starts playing back: after that, a
    // phone speaker's own playback of the loop would be heard and mistaken for a hit.
    // The end is only snapped when the start was, so the length is hit-to-hit.
    const searchEnd = Math.min(release + SNAP_AFTER, this.origin - 0.002);
    await this.waitForFrame(Math.round(searchEnd * sr) + latFrames, 1500);
    if (tr.data == null || this.fixedFrames !== L) return { ok: true, free: true, snapped, seconds: L / sr };
    const e1 = s1 != null ? this.findOnset(release - SNAP_BEFORE, searchEnd) : null;
    if (e1 != null) {
      const L2 = Math.round((e1 - ONSET_LEAD) * sr) - startFrame;
      const elapsed = Math.ceil((c.currentTime + 0.025) * sr) - this.originFrame;
      if (L2 > 0.3 * sr && Math.abs(L2 - L) <= (SNAP_BEFORE + SNAP_AFTER) * sr && elapsed < Math.min(L, L2) - 0.01 * sr) {
        L = L2;
        this.fixedFrames = L;
        this.deriveGrid();
        this.nextBeat = Math.max(0, Math.floor(elapsed / (L / this.beatsPerLoop)) + 1);
        snapped = snapped === 'start' ? 'both' : 'end';
      }
    }
    await this.waitForFrame(startFrame + latFrames + L, 1500);
    if (tr.data == null) return { ok: true, free: true, snapped, seconds: L / sr };
    tr.data = this.cutLoop(startFrame + latFrames, L);
    tr.play = null;
    tr.env = envelope(tr.data, 240);
    this.undoStack = [{ track: tk.track, data: null, muted: false }];
    if (this.playing) this.startTrack(tr);
    this.queueRender(tr);
    this.emit('change', { edited: true, snapped });
    return { ok: true, free: true, snapped, seconds: L / sr };
  }

  cutLoop(capStart, L) {
    const out = new Float32Array(L);
    const N = this.ringSize;
    const g = this.inputBoost;
    const fin = Math.round(0.002 * this.sr);
    const fout = Math.round(0.003 * this.sr);
    const avail = Math.max(0, Math.min(L, this.ringEnd - capStart));
    for (let k = 0; k < avail; k++) {
      let w = g;
      if (k < fin) w *= k / fin;
      else if (k > L - fout) w *= (L - k) / fout;
      out[k] = this.ring[mod(capStart + k, N)] * w;
    }
    return out;
  }

  // Strongest sharp rise in level within an audible-time window, or null.
  findOnset(t0, t1) {
    const lat = Math.round(this.latency * this.sr);
    const f = this.onsetInFrames(Math.round(t0 * this.sr) + lat, Math.round(t1 * this.sr) + lat);
    return f == null ? null : (f - lat) / this.sr;
  }

  // Strongest sharp rise in the captured audio between two capture frames.
  onsetInFrames(from, to) {
    const sr = this.sr;
    const N = this.ringSize;
    const hop = Math.max(1, Math.round(0.002 * sr));
    const hist = 6;
    const f0 = from - hist * hop;
    const f1 = Math.min(to, this.ringEnd);
    if (f1 - f0 < hop * (hist + 4) || this.ringEnd - f0 > N) return null;
    const m = Math.floor((f1 - f0) / hop);
    const env = new Float32Array(m);
    for (let j = 0; j < m; j++) {
      let s = 0;
      const a = f0 + j * hop;
      for (let k = 0; k < hop; k++) s += Math.abs(this.ring[mod(a + k, N)]);
      env[j] = s / hop;
    }
    let bestJ = -1;
    let best = 0;
    for (let j = hist; j < m; j++) {
      let base = 0;
      for (let q = j - hist; q < j; q++) base = Math.max(base, env[q]);
      const rise = env[j] - base;
      if (env[j] > 0.012 && env[j] > base * 2.5 && rise > best) { best = rise; bestJ = j; }
    }
    if (bestJ < 0) return null;
    // Refine to the first sample that clearly breaks above the preceding level.
    let base = 0;
    for (let q = bestJ - hist; q < bestJ; q++) base = Math.max(base, env[q]);
    const thr = base * 2 + (env[bestJ] - base) * 0.25;
    let f = f0 + (bestJ - 1) * hop;
    const stop = f0 + (bestJ + 1) * hop;
    while (f < stop && Math.abs(this.ring[mod(f, N)]) < thr) f++;
    return f;
  }

  // Clap-along sync: works with headphones (the speaker check can't hear through
  // them). Four count-in clicks, then the player claps or says "ta" on eight more.
  // The median gap between each click and the clap the mic hears is exactly the
  // shift a recorded layer needs on this setup, including Bluetooth delay.
  async calibrateClap() {
    if (!this.ready) throw new Error('Audio is not running yet.');
    if (this.take) throw new Error('Finish the recording first.');
    if (this.playing) this.stop();
    const c = this.ctx;
    const sr = this.sr;
    const gap = 0.6;
    const lead = 4;
    const claps = 8;
    const t0 = c.currentTime + 0.4;
    for (let i = 0; i < lead + claps; i++) {
      const s = c.createBufferSource();
      s.buffer = i < lead ? this.clickLo : this.clickHi;
      const g = c.createGain();
      g.gain.value = 0.9;
      s.connect(g).connect(this.probeBus);
      s.start(t0 + i * gap);
    }
    this.emit('calibrating', { t0, gap, lead, claps });
    const end = t0 + (lead + claps - 1) * gap + 0.55;
    await this.waitForFrame(Math.round(end * sr) + 10, Math.ceil((end - c.currentTime) * 1000) + 3000);
    const delays = [];
    for (let i = lead; i < lead + claps; i++) {
      const T = t0 + i * gap;
      const f = this.onsetInFrames(Math.round((T - 0.12) * sr), Math.round((T + 0.5) * sr));
      if (f != null) delays.push(f / sr - T);
    }
    if (delays.length < 5) throw new Error("Didn't hear enough claps. Clap (or say “ta”) close to the phone on each of the last 8 clicks.");
    delays.sort((a, b) => a - b);
    const q1 = delays[Math.floor(delays.length * 0.25)];
    const q3 = delays[Math.floor(delays.length * 0.75)];
    const median = delays[Math.floor(delays.length / 2)];
    if (q3 - q1 > 0.07) throw new Error('The claps were too spread out to measure. Try again, clapping right on each click.');
    if (median < -0.05 || median > 0.6) throw new Error('That result looks off. Try again in a quieter spot.');
    this.setLatency(Math.max(0, median), 'clap');
    return { ms: Math.round(Math.max(0, median) * 1000), heard: delays.length, of: claps, spreadMs: Math.round((q3 - q1) * 1000) };
  }

  // Free loops: infer a beat grid so an optional click plays in the player's time.
  deriveGrid() {
    const L = this.fixedFrames / this.sr;
    let best = null;
    for (const bars of [1, 2, 4, 8]) {
      const bpm = (60 * bars * this.beatsPerBar) / L;
      const score = Math.abs(Math.log2(bpm / 104));
      if (bpm >= 58 && bpm <= 190 && (!best || score < best.score)) best = { bars, bpm, score };
    }
    if (!best) best = { bars: 1, bpm: (60 * this.beatsPerBar) / L };
    this.bars = best.bars;
    this.bpm = best.bpm;
  }

  // New audio for a track. The processed sound is rendered in the background; the
  // track's previous sound keeps playing until the new one is ready, then swaps in
  // on an exact sample. A brand-new track enters already processed.
  setTrackData(tr, data) {
    tr.data = data;
    if (!data) {
      tr.token++;
      tr.play = null;
      tr.env = null;
      tr.rendering = false;
      tr.info = null;
      if (tr.src) { try { tr.src.stop(); } catch { /* ignore */ } tr.src = null; }
      return;
    }
    if (tr.play && tr.play.length !== data.length) tr.play = null;
    if (!tr.play) tr.env = envelope(data, 240);
    this.queueRender(tr, 0);
  }

  queueRender(tr, delay = 0) {
    clearTimeout(tr.timer);
    const token = ++tr.token;
    tr.rendering = true;
    tr.timer = setTimeout(() => {
      this.renderQueue = this.renderQueue.then(() => this.renderNow(tr, token)).catch((err) => console.error(err));
    }, delay);
  }

  async renderNow(tr, token) {
    if (token !== tr.token || !tr.data) return;
    const data = tr.data;
    let result = null;
    try {
      result = await renderTrack(data, { sr: this.sr, beatDur: this.beatDur, fx: tr.fx, nudge: tr.nudge });
    } catch (err) {
      console.error('render failed', err);
    }
    if (token !== tr.token || tr.data !== data) return;
    tr.play = result ? result.out : data;
    tr.info = result ? result.info : { error: true };
    tr.env = envelope(tr.play, 240);
    tr.rendering = false;
    if (this.playing) this.startTrack(tr);
    this.emit('change');
  }

  setTrackFx(i, patch) {
    const tr = this.tracks[i];
    if (patch.sound && patch.sound !== tr.fx.sound) tr.fx = { ...soundDefaults(patch.sound), snap: tr.fx.snap };
    tr.fx = { ...tr.fx, ...patch };
    if (tr.data) this.queueRender(tr, patch.sound ? 0 : 220);
    this.emit('change', { edited: true });
  }

  setTrackNudge(i, ms) {
    const tr = this.tracks[i];
    tr.nudge = clamp(Math.round(ms), -150, 150);
    if (tr.data) this.queueRender(tr, 120);
    this.emit('change', { edited: true });
  }

  setTrackVolume(i, v) {
    const tr = this.tracks[i];
    tr.volume = clamp(v, 0, 1.6);
    this.applyGain(tr);
    this.emit('change', { edited: true });
  }

  // What the new layer was played against: every other track, plus the click grid
  // in fixed-tempo mode. Returns null when there's nothing to lock to.
  grooveReference(index, prevOfThisTrack) {
    const L = this.loopFrames;
    const ref = new Float32Array(L);
    let any = false;
    const addSig = (d) => { if (d && d.length === L) { for (let i = 0; i < L; i++) ref[i] += d[i]; any = true; } };
    this.tracks.forEach((t, j) => { if (j !== index) addSig(t.data); });
    addSig(prevOfThisTrack);
    if (!this.free && this.metronome) {
      for (let b = 0; b < this.beatsPerLoop; b++) {
        const at = Math.round((b * L) / this.beatsPerLoop);
        const s = (b % this.beatsPerBar === 0 ? this.clickHi : this.clickLo).getChannelData(0);
        for (let k = 0; k < s.length; k++) ref[(at + k) % L] += s[k] * 0.5;
      }
      any = true;
    }
    return any ? ref : null;
  }

  // ---------- editing ----------
  pushUndo(entry) {
    this.undoStack.push(entry);
    if (this.undoStack.length > 24) this.undoStack.shift();
  }

  undo() {
    const e = this.undoStack.pop();
    if (!e) return false;
    const tr = this.tracks[e.track];
    tr.muted = e.muted;
    this.applyGain(tr);
    this.setTrackData(tr, e.data);
    this.emit('change', { edited: true });
    return true;
  }

  clearTrack(i) {
    const tr = this.tracks[i];
    if (!tr.data) return;
    this.pushUndo({ track: i, data: tr.data, muted: tr.muted });
    tr.muted = false;
    this.applyGain(tr);
    this.setTrackData(tr, null);
    this.emit('change', { edited: true });
  }

  toggleMute(i) {
    const tr = this.tracks[i];
    if (!tr.data) return;
    tr.muted = !tr.muted;
    this.applyGain(tr);
    this.emit('change', { edited: true });
  }

  applyGain(tr) {
    if (!tr.gain) return;
    const now = this.ctx.currentTime;
    tr.gain.gain.cancelScheduledValues(now);
    tr.gain.gain.setTargetAtTime(tr.muted ? 0 : tr.volume, now, 0.012);
  }

  setClickLevel(v) {
    this.clickLevel = v;
    if (this.clickBus) this.clickBus.gain.setTargetAtTime(v, this.ctx.currentTime, 0.02);
    this.emit('change', { edited: true });
  }

  // Tempo / bars / meter only change while the idea is empty.
  setTiming({ bpm = this.bpm, bars = this.bars, beatsPerBar = this.beatsPerBar, free = this.free } = {}) {
    if (this.locked) return false;
    const wasPlaying = this.playing;
    if (wasPlaying) this.stop();
    this.fixedFrames = null;
    this.free = free;
    this.bpm = clamp(Math.round(bpm), 50, 220);
    this.bars = bars;
    this.beatsPerBar = beatsPerBar;
    if (wasPlaying) this.start();
    this.emit('change', { edited: true });
    return true;
  }

  // ---------- calibration ----------
  // Plays a short burst of clicks through the speaker and measures how late the
  // microphone hears them. That delay is exactly the shift a recorded layer needs.
  async calibrate() {
    if (!this.ready) throw new Error('Audio is not running yet.');
    if (this.take) throw new Error('Finish the recording first.');
    if (this.playing) this.stop();
    const c = this.ctx;
    const sr = this.sr;
    const count = 8;
    const gap = 0.45;
    const window = 0.4;
    const t0 = c.currentTime + 0.35;
    for (let i = 0; i < count; i++) {
      const s = c.createBufferSource();
      s.buffer = this.probe;
      s.connect(this.probeBus);
      s.start(t0 + i * gap);
    }
    const quietFrom = Math.round((t0 - 0.25) * sr);
    const lastFrame = Math.round((t0 + (count - 1) * gap + window) * sr) + 10;
    this.emit('calibrating', { seconds: lastFrame / sr - c.currentTime });
    await this.waitForFrame(lastFrame, 6000);

    const N = this.ringSize;
    const at = (f) => this.ring[mod(f, N)];
    let floor = 0;
    for (let f = quietFrom; f < quietFrom + Math.round(0.22 * sr); f++) floor = Math.max(floor, Math.abs(at(f)));

    const delays = [];
    for (let i = 0; i < count; i++) {
      const a = Math.round((t0 + i * gap) * sr);
      const w = Math.round(window * sr);
      let peak = 0;
      for (let k = 0; k < w; k++) peak = Math.max(peak, Math.abs(at(a + k)));
      if (peak < 0.004 || peak < floor * 4) continue;
      const thr = Math.max(floor * 3, peak * 0.35);
      for (let k = 0; k < w; k++) {
        if (Math.abs(at(a + k)) >= thr) { delays.push(k / sr); break; }
      }
    }
    if (delays.length < 5) {
      throw new Error("Couldn't hear the test clicks. Unplug headphones, turn the volume up, keep quiet, and try again.");
    }
    delays.sort((x, y) => x - y);
    const mid = delays.slice(1, -1);
    const spread = mid[mid.length - 1] - mid[0];
    if (spread > 0.012) throw new Error('The clicks came back unevenly (too much background noise?). Try again somewhere quieter.');
    const median = delays[Math.floor(delays.length / 2)];
    this.setLatency(median, 'calibrated');
    return { ms: Math.round(median * 1000), spreadMs: spread * 1000, heard: delays.length, of: count };
  }

  // ---------- persistence & export ----------
  snapshot() {
    return {
      v: 1, sr: this.sr, bpm: this.bpm, bars: this.bars, beatsPerBar: this.beatsPerBar,
      free: this.free, frames: this.fixedFrames,
      metronome: this.metronome, countIn: this.countIn, clickLevel: this.clickLevel,
      tracks: this.tracks.map((t) => ({ data: t.data, muted: t.muted, volume: t.volume, fx: t.fx, nudge: t.nudge })),
    };
  }

  load(s) {
    this.stop();
    this.take = null;
    this.undoStack = [];
    this.bpm = s?.bpm ?? 96;
    this.bars = s?.bars ?? 2;
    this.beatsPerBar = s?.beatsPerBar ?? 4;
    this.free = s?.free ?? true;
    this.fixedFrames = s?.frames ? Math.round((s.frames * this.sr) / (s.sr || this.sr)) : null;
    this.metronome = s?.metronome ?? !this.free;
    this.countIn = s?.countIn ?? true;
    if (s?.clickLevel != null) this.setClickLevel(s.clickLevel);
    const L = this.loopFrames;
    this.tracks.forEach((tr, i) => {
      const src = s?.tracks?.[i];
      tr.muted = !!src?.muted;
      tr.volume = src?.volume ?? 1;
      tr.fx = src?.fx && SOUNDS[src.fx.sound] ? { ...soundDefaults(src.fx.sound), ...src.fx } : defaultFx(i);
      tr.nudge = src?.nudge ?? 0;
      tr.aligned = 0;
      tr.play = null;
      this.applyGain(tr);
      let data = src?.data || null;
      if (data && data.length !== L) data = resample(data, L);
      this.setTrackData(tr, data);
    });
    this.emit('change');
  }

  mixdown(minSeconds = 16) {
    const L = this.loopFrames;
    const loops = clamp(Math.ceil(minSeconds / this.loopDur), 2, 8);
    const out = new Float32Array(L * loops);
    for (const tr of this.tracks) {
      if (!tr.data || tr.muted) continue;
      const src = tr.play && tr.play.length === L ? tr.play : tr.data;
      for (let k = 0; k < loops; k++) {
        const base = k * L;
        for (let i = 0; i < L; i++) out[base + i] += src[i] * tr.volume;
      }
    }
    let peak = 0;
    for (let i = 0; i < out.length; i++) peak = Math.max(peak, Math.abs(out[i]));
    if (peak > 0.95) { const s = 0.95 / peak; for (let i = 0; i < out.length; i++) out[i] *= s; }
    const fade = Math.round(0.02 * this.sr);
    for (let i = 0; i < fade; i++) out[out.length - 1 - i] *= i / fade;
    return { samples: out, sampleRate: this.sr, loops };
  }
}

function shiftArr(x, s) {
  const n = x.length;
  const y = new Float32Array(n);
  for (let i = 0; i < n; i++) y[mod(i + s, n)] = x[i];
  return y;
}

export function envelope(data, bins) {
  const env = new Float32Array(bins);
  const step = data.length / bins;
  let max = 0;
  for (let b = 0; b < bins; b++) {
    const a = Math.floor(b * step);
    const z = Math.floor((b + 1) * step);
    let p = 0;
    for (let i = a; i < z; i += 2) { const v = Math.abs(data[i]); if (v > p) p = v; }
    env[b] = p;
    if (p > max) max = p;
  }
  const norm = max > 0 ? 1 / Math.sqrt(max) : 0;
  for (let b = 0; b < bins; b++) env[b] = Math.sqrt(env[b]) * norm;
  return env;
}

function softClipCurve(n = 4096) {
  const curve = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const x = ((i / (n - 1)) * 2 - 1) * 2;
    const a = Math.abs(x);
    const y = a <= 0.7 ? a : 0.7 + 0.3 * Math.tanh((a - 0.7) / 0.3);
    curve[i] = Math.sign(x) * y;
  }
  return curve;
}

function resample(data, length) {
  const out = new Float32Array(length);
  const ratio = (data.length - 1) / Math.max(1, length - 1);
  for (let i = 0; i < length; i++) {
    const x = i * ratio;
    const j = Math.floor(x);
    const f = x - j;
    out[i] = data[j] * (1 - f) + (data[j + 1] ?? data[j]) * f;
  }
  return out;
}
