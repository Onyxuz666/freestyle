// Pure DSP for Freestyle (no Web Audio): runs on the main thread or in a worker.
// Every function treats a loop as circular, so effects wrap cleanly at the seam,
// and nothing here moves audio in time: hits and notes stay where they were played.

export const SOUNDS = {
  raw:   { label: 'Raw',        blend: 0,    space: 0.12, echo: 0,    tone: 0.5,  note: 'Your recording, just cleaned up a little.' },
  drums: { label: 'Drum kit',   blend: 0.9,  space: 0.1,  echo: 0,    tone: 0.55, note: 'Beatbox in, drums out: “b/boom” → kick, “k/pf/psh” → snare, “ts/t” → hi-hat.' },
  perc:  { label: 'Perc kit',   blend: 0.85, space: 0.18, echo: 0,    tone: 0.6,  note: 'Beatbox in, hand percussion out: conga, clap and shaker.' },
  bass:  { label: 'Bass synth', blend: 0.95, space: 0.04, echo: 0,    tone: 0.4,  note: 'Hum a bass line. It plays an octave down, snapped to notes.' },
  lead:  { label: 'Synth lead', blend: 0.85, space: 0.22, echo: 0.22, tone: 0.55, note: 'Hum or sing a melody. It becomes a synth, snapped to notes.' },
  pad:   { label: 'Pad',        blend: 0.9,  space: 0.5,  echo: 0.08, tone: 0.45, note: 'Hum long notes. They become a warm chord pad.' },
  vocal: { label: 'Vocal',      blend: 0,    space: 0.25, echo: 0.12, tone: 0.6,  note: 'Your voice, evened out with presence and a bit of room.' },
  wash:  { label: 'Wash',       blend: 0,    space: 0.85, echo: 0.3,  tone: 0.35, note: 'Turns anything into a soft ambient texture.' },
  lofi:  { label: 'Lo-fi',      blend: 0,    space: 0.18, echo: 0.35, tone: 0.5,  note: 'Old-radio voice with echo.' },
};
export const SOUND_ORDER = ['drums', 'perc', 'bass', 'lead', 'pad', 'vocal', 'wash', 'lofi', 'raw'];
export const ROLE_SOUND = ['drums', 'bass', 'pad', 'lead', 'vocal', 'perc', 'wash', 'lofi'];
export const INSTRUMENTS = new Set(['drums', 'perc', 'bass', 'lead', 'pad']);

export function soundDefaults(sound) {
  const s = SOUNDS[sound] || SOUNDS.raw;
  return { sound: SOUNDS[sound] ? sound : 'raw', blend: s.blend, space: s.space, echo: s.echo, tone: s.tone, snap: true };
}
export function defaultFx(index) { return soundDefaults(ROLE_SOUND[index] || 'raw'); }

const mod = (a, n) => ((a % n) + n) % n;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// ---------------------------------------------------------------- filters
export function biquadCoeffs(type, f, q, sr, gainDb = 0) {
  const w = (2 * Math.PI * Math.min(f, sr * 0.49)) / sr;
  const cw = Math.cos(w);
  const sw = Math.sin(w);
  const alpha = sw / (2 * q);
  const A = Math.pow(10, gainDb / 40);
  let b0, b1, b2, a0, a1, a2;
  if (type === 'lowpass') { b0 = (1 - cw) / 2; b1 = 1 - cw; b2 = (1 - cw) / 2; a0 = 1 + alpha; a1 = -2 * cw; a2 = 1 - alpha; }
  else if (type === 'highpass') { b0 = (1 + cw) / 2; b1 = -(1 + cw); b2 = (1 + cw) / 2; a0 = 1 + alpha; a1 = -2 * cw; a2 = 1 - alpha; }
  else if (type === 'bandpass') { b0 = alpha; b1 = 0; b2 = -alpha; a0 = 1 + alpha; a1 = -2 * cw; a2 = 1 - alpha; }
  else if (type === 'peaking') { b0 = 1 + alpha * A; b1 = -2 * cw; b2 = 1 - alpha * A; a0 = 1 + alpha / A; a1 = -2 * cw; a2 = 1 - alpha / A; }
  else throw new Error(`filter ${type}`);
  return [b0 / a0, b1 / a0, b2 / a0, a1 / a0, a2 / a0];
}

// IIR filter. circular=true runs the loop twice so the seam sees steady state.
export function filter(x, c, circular = true) {
  const [b0, b1, b2, a1, a2] = c;
  const n = x.length;
  const y = new Float32Array(n);
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  const passes = circular ? 2 : 1;
  for (let p = 0; p < passes; p++) {
    for (let i = 0; i < n; i++) {
      const xi = x[i];
      const yi = b0 * xi + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
      x2 = x1; x1 = xi; y2 = y1; y1 = yi;
      if (p === passes - 1) y[i] = yi;
    }
  }
  return y;
}
const bq = (x, type, f, q, sr, circ = true, g = 0) => filter(x, biquadCoeffs(type, f, q, sr, g), circ);

export function shift(x, s) {
  const n = x.length;
  if (!s || !n) return x;
  const y = new Float32Array(n);
  for (let i = 0; i < n; i++) y[mod(i + s, n)] = x[i];
  return y;
}

export function rms(x) {
  let s = 0;
  for (let i = 0; i < x.length; i++) s += x[i] * x[i];
  return Math.sqrt(s / Math.max(1, x.length));
}
export function peak(x) {
  let p = 0;
  for (let i = 0; i < x.length; i++) { const v = Math.abs(x[i]); if (v > p) p = v; }
  return p;
}

// ---------------------------------------------------------------- onsets
// Returns [{ n: sample index, strength }] for sharp rises in level (circular).
export function onsets(x, sr, { minGapMs = 70, rel = 0.07 } = {}) {
  const L = x.length;
  const hop = Math.max(1, Math.round(sr / 1000));
  const m = Math.floor(L / hop);
  if (m < 20) return [];
  const env = new Float32Array(m);
  let P = 0;
  for (let j = 0; j < m; j++) {
    let s = 0;
    const a = j * hop;
    for (let k = 0; k < hop; k++) s += Math.abs(x[a + k]);
    env[j] = s / hop;
    if (env[j] > P) P = env[j];
  }
  if (P < 1e-4) return [];
  const found = [];
  let lastJ = -1e9;
  for (let j = 0; j < m; j++) {
    const e = env[j];
    if (e < rel * P) continue;
    let base = 0;
    for (let q = j - 12; q <= j - 3; q++) base = Math.max(base, env[mod(q, m)]);
    if (e > base * 2.2 + 0.015 * P && j - lastJ >= minGapMs) {
      let pk = 0;
      for (let q = j; q < j + 25; q++) pk = Math.max(pk, env[mod(q, m)]);
      const thr = base * 1.5 + (e - base) * 0.3;
      let n = (j - 1) * hop;
      const stop = (j + 1) * hop;
      while (n < stop && Math.abs(x[mod(n, L)]) < thr) n++;
      found.push({ n: mod(n, L), strength: pk, j });
      lastJ = j;
    }
  }
  // Circular seam: drop a duplicate that sits right before the first onset.
  if (found.length > 1) {
    const first = found[0];
    const last = found[found.length - 1];
    if (first.j + m - last.j < minGapMs) {
      if (last.strength > first.strength) found.shift(); else found.pop();
    }
  }
  return found;
}

// Onset-strength curve at 1 ms resolution, used for groove alignment.
export function onsetCurve(x, sr) {
  const hop = Math.max(1, Math.round(sr / 1000));
  const m = Math.floor(x.length / hop);
  const env = new Float32Array(m);
  for (let j = 0; j < m; j++) {
    let s = 0;
    const a = j * hop;
    for (let k = 0; k < hop; k++) s += Math.abs(x[a + k]);
    env[j] = s / hop;
  }
  const c = new Float32Array(m);
  let max = 0;
  for (let j = 0; j < m; j++) {
    let base = 0;
    for (let q = j - 8; q <= j - 2; q++) base = Math.max(base, env[mod(q, m)]);
    const r = Math.max(0, env[j] - base * 1.2);
    c[j] = r;
    if (r > max) max = r;
  }
  if (max > 0) for (let j = 0; j < m; j++) c[j] = c[j] / max < 0.12 ? 0 : c[j] / max;
  return c;
}

// Best circular shift (in ms) that lines the new take's hits up with the reference
// groove. Returns 0 unless the improvement is clear.
export function bestLagMs(take, ref, sr, maxMs = 90) {
  const a = onsetCurve(take, sr);
  const b0 = onsetCurve(ref, sr);
  const m = Math.min(a.length, b0.length);
  if (!m) return { lagMs: 0, confident: false };
  // Smooth the reference so near-misses still count (±6 ms triangle).
  const b = new Float32Array(m);
  const R = 6;
  for (let j = 0; j < m; j++) {
    if (!b0[j]) continue;
    for (let q = -R; q <= R; q++) b[mod(j + q, m)] = Math.max(b[mod(j + q, m)], b0[j] * (1 - Math.abs(q) / (R + 1)));
  }
  const idx = [];
  for (let j = 0; j < m; j++) if (a[j] > 0) idx.push(j);
  if (idx.length < 2) return { lagMs: 0, confident: false };
  let total = 0;
  for (const j of idx) total += a[j];
  const score = (lag) => { let s = 0; for (const j of idx) s += a[j] * b[mod(j + lag, m)]; return s; };
  const s0 = score(0);
  let best = s0;
  let bestLag = 0;
  for (let lag = -maxMs; lag <= maxMs; lag++) {
    const s = score(lag);
    if (s > best + 1e-9 || (Math.abs(s - best) < 1e-9 && Math.abs(lag) < Math.abs(bestLag))) { best = s; bestLag = lag; }
  }
  const confident = best > total * 0.25 && best > s0 * 1.15 + total * 0.02;
  return { lagMs: confident ? bestLag : 0, confident, match: best / total };
}

// ---------------------------------------------------------------- drum kits
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function normalizePeak(x, to = 1) {
  const p = peak(x);
  if (p > 0) for (let i = 0; i < x.length; i++) x[i] *= to / p;
  return x;
}
const kitCache = new Map();
function getKit(sr, kit) {
  const key = `${kit}:${sr}`;
  if (kitCache.has(key)) return kitCache.get(key);
  const r = rng(kit === 'perc' ? 11 : 7);
  const noise = (n) => { const a = new Float32Array(n); for (let i = 0; i < n; i++) a[i] = r() * 2 - 1; return a; };
  const S = {};
  if (kit === 'drums') {
    {
      const n = Math.round(0.5 * sr); const a = new Float32Array(n); const nz = bq(noise(n), 'highpass', 2000, 0.7, sr, false);
      let ph = 0;
      for (let i = 0; i < n; i++) {
        const t = i / sr;
        ph += (2 * Math.PI * (46 + 115 * Math.exp(-t / 0.03))) / sr;
        const v = Math.sin(ph) * Math.exp(-t / 0.2) + nz[i] * Math.exp(-t / 0.0018) * 0.6;
        a[i] = Math.tanh(1.8 * v);
      }
      S.kick = normalizePeak(a);
    }
    {
      const n = Math.round(0.4 * sr); const a = new Float32Array(n);
      const nz = bq(bq(noise(n), 'bandpass', 2200, 0.55, sr, false), 'highpass', 600, 0.7, sr, false);
      normalizePeak(nz);
      for (let i = 0; i < n; i++) {
        const t = i / sr;
        a[i] = (Math.sin(2 * Math.PI * 190 * t) * Math.exp(-t / 0.045) * 0.55 + Math.sin(2 * Math.PI * 335 * t) * Math.exp(-t / 0.03) * 0.2)
          + nz[i] * Math.exp(-t / 0.11) * 0.95;
      }
      S.snare = normalizePeak(a);
    }
    {
      const n = Math.round(0.14 * sr); const nz = bq(bq(noise(n), 'highpass', 7500, 0.7, sr, false), 'highpass', 7500, 0.7, sr, false);
      for (let i = 0; i < n; i++) nz[i] *= Math.exp(-(i / sr) / 0.026);
      S.hat = normalizePeak(nz, 0.7);
    }
    {
      const n = Math.round(0.6 * sr); const nz = bq(bq(noise(n), 'highpass', 6500, 0.7, sr, false), 'highpass', 6500, 0.7, sr, false);
      for (let i = 0; i < n; i++) nz[i] *= Math.exp(-(i / sr) / 0.18);
      S.open = normalizePeak(nz, 0.6);
    }
  } else {
    {
      const n = Math.round(0.45 * sr); const a = new Float32Array(n); const nz = bq(noise(n), 'bandpass', 1500, 1, sr, false);
      let ph = 0;
      for (let i = 0; i < n; i++) {
        const t = i / sr;
        ph += (2 * Math.PI * 168 * (1 + 0.18 * Math.exp(-t / 0.008))) / sr;
        a[i] = Math.sin(ph) * Math.exp(-t / 0.13) + nz[i] * Math.exp(-t / 0.003) * 0.3;
      }
      S.kick = normalizePeak(a);
    }
    {
      const n = Math.round(0.35 * sr); const nz = bq(bq(noise(n), 'bandpass', 1250, 1.1, sr, false), 'highpass', 500, 0.7, sr, false);
      normalizePeak(nz);
      const a = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        const t = i / sr;
        let e = 0;
        for (const s of [0, 0.009, 0.018]) if (t >= s) e = Math.max(e, Math.exp(-(t - s) / 0.004));
        if (t >= 0.018) e = Math.max(e, 0.55 * Math.exp(-(t - 0.018) / 0.085));
        a[i] = nz[i] * e;
      }
      S.snare = normalizePeak(a);
    }
    {
      const n = Math.round(0.16 * sr); const nz = bq(noise(n), 'bandpass', 6500, 0.9, sr, false);
      for (let i = 0; i < n; i++) { const t = i / sr; nz[i] *= Math.min(1, t / 0.006) * Math.exp(-t / 0.045); }
      S.hat = normalizePeak(nz, 0.6);
    }
    {
      const n = Math.round(0.4 * sr); const nz = bq(noise(n), 'bandpass', 6000, 0.9, sr, false);
      for (let i = 0; i < n; i++) { const t = i / sr; nz[i] *= Math.min(1, t / 0.012) * Math.exp(-t / 0.11); }
      S.open = normalizePeak(nz, 0.55);
    }
  }
  kitCache.set(key, S);
  return S;
}

export function classifyHits(x, sr, found) {
  const L = x.length;
  const low = bq(bq(x, 'lowpass', 220, 0.707, sr), 'lowpass', 220, 0.707, sr);
  const high = bq(bq(x, 'highpass', 5000, 0.707, sr), 'highpass', 5000, 0.707, sr);
  const seg = Math.round(0.04 * sr);
  const feats = found.map((o) => {
    let et = 0, el = 0, eh = 0, zc = 0, prev = x[o.n];
    for (let k = 0; k < seg; k++) {
      const i = mod(o.n + k, L);
      const v = x[i];
      et += v * v; el += low[i] * low[i]; eh += high[i] * high[i];
      if ((v >= 0) !== (prev >= 0)) zc++;
      prev = v;
    }
    // decay: how long until the level falls below 20% of the hit's peak
    let pk = 0;
    for (let k = 0; k < seg; k++) pk = Math.max(pk, Math.abs(x[mod(o.n + k, L)]));
    let dec = 0;
    const win = Math.round(0.005 * sr);
    for (let k = 0; k < Math.round(0.45 * sr); k += win) {
      let p = 0;
      for (let q = 0; q < win; q++) p = Math.max(p, Math.abs(x[mod(o.n + k + q, L)]));
      if (p < pk * 0.2) { dec = k / sr; break; }
      dec = k / sr;
    }
    const lowR = el / (et || 1);
    const highR = eh / (et || 1);
    const zcr = (zc * sr) / (2 * seg);
    return { lowR, highR, zcr, dec, bright: Math.log(zcr + 50) + 2.5 * highR - 3 * lowR };
  });
  const kinds = feats.map((f) => {
    if (f.lowR > 0.3 || (f.zcr < 900 && f.highR < 0.1)) return 'kick';
    if ((f.highR > 0.45 && f.zcr > 6000) || f.zcr > 9000) return f.dec > 0.13 ? 'open' : 'hat';
    return 'snare';
  });
  // If nothing read as a kick, treat clearly darker hits as kicks (phone mics lose lows).
  if (feats.length >= 3 && !kinds.includes('kick')) {
    const sorted = feats.map((f) => f.bright).sort((p, q) => p - q);
    const med = sorted[Math.floor(sorted.length / 2)];
    feats.forEach((f, i) => { if (f.bright < med - 0.7) kinds[i] = 'kick'; });
  }
  return { kinds, feats };
}

export function replaceDrums(x, sr, kit = 'drums') {
  const L = x.length;
  const out = new Float32Array(L);
  const found = onsets(x, sr);
  const counts = { kick: 0, snare: 0, hat: 0, open: 0 };
  if (!found.length) return { out, counts, hits: 0 };
  const { kinds } = classifyHits(x, sr, found);
  const K = getKit(sr, kit);
  let maxS = 0;
  for (const o of found) maxS = Math.max(maxS, o.strength);
  found.forEach((o, i) => {
    const kind = kinds[i];
    counts[kind]++;
    const v = Math.pow(clamp(o.strength / maxS, 0.25, 1), 0.7);
    const s = K[kind];
    for (let k = 0; k < s.length; k++) out[(o.n + k) % L] += s[k] * v;
  });
  return { out, counts, hits: found.length };
}

// ---------------------------------------------------------------- pitch → synth
export function trackPitch(x, sr) {
  const D = Math.max(1, Math.round(sr / 11025));
  const fs = sr / D;
  let lp = x;
  if (D > 1) lp = bq(bq(x, 'lowpass', fs * 0.4, 0.707, sr), 'lowpass', fs * 0.4, 0.707, sr);
  const n = Math.floor(x.length / D);
  const y = new Float32Array(n);
  for (let i = 0; i < n; i++) y[i] = lp[i * D];
  const W = Math.round(0.03 * fs);
  const hop = Math.max(1, Math.round(0.008 * fs));
  const minLag = Math.floor(fs / 1000);
  const maxLag = Math.min(W - 1, Math.ceil(fs / 62));
  const frames = Math.ceil(n / hop);
  const f0 = new Float32Array(frames);
  const conf = new Float32Array(frames);
  const level = new Float32Array(frames);
  const buf = new Float32Array(W + maxLag + 2);
  const d = new Float32Array(maxLag + 2);
  let maxLevel = 0;
  for (let f = 0; f < frames; f++) {
    const start = f * hop - (W >> 1);
    let s = 0;
    for (let j = 0; j < W; j++) { const v = y[mod(start + j, n)]; s += v * v; }
    level[f] = Math.sqrt(s / W);
    if (level[f] > maxLevel) maxLevel = level[f];
  }
  const gate = maxLevel * 0.06;
  for (let f = 0; f < frames; f++) {
    if (level[f] < gate) continue;
    const start = f * hop - (W >> 1);
    for (let j = 0; j < buf.length; j++) buf[j] = y[mod(start + j, n)];
    let run = 0;
    d[0] = 1;
    let tau = -1;
    for (let t = 1; t <= maxLag + 1; t++) {
      let s = 0;
      for (let j = 0; j < W; j++) { const diff = buf[j] - buf[j + t]; s += diff * diff; }
      run += s;
      d[t] = run > 0 ? (s * t) / run : 1;
    }
    for (let t = minLag; t <= maxLag; t++) {
      if (d[t] < 0.15) {
        while (t + 1 <= maxLag && d[t + 1] < d[t]) t++;
        tau = t;
        break;
      }
    }
    if (tau < 0) {
      let best = 1e9;
      for (let t = minLag; t <= maxLag; t++) if (d[t] < best) { best = d[t]; tau = t; }
    }
    const a = d[tau - 1] ?? d[tau];
    const b = d[tau];
    const c = d[tau + 1] ?? d[tau];
    const den = a - 2 * b + c;
    const better = den !== 0 ? tau + (a - c) / (2 * den) : tau;
    f0[f] = fs / better;
    conf[f] = 1 - b;
  }
  return { f0, conf, level, hopSamples: hop * D, frames, gate };
}

const midiToHz = (m) => 440 * Math.pow(2, (m - 69) / 12);

function notesFrom(track, mode, snap) {
  const { f0, conf, level, frames, gate: levelGate } = track;
  const voiced = new Uint8Array(frames);
  const midi = new Float32Array(frames);
  for (let f = 0; f < frames; f++) {
    if (f0[f] > 0 && conf[f] > 0.72 && level[f] > levelGate * 1.5) { voiced[f] = 1; midi[f] = 69 + 12 * Math.log2(f0[f] / 440); }
  }
  // Octave-error repair and median smoothing over voiced neighbours.
  const fixed = new Float32Array(frames);
  for (let f = 0; f < frames; f++) {
    if (!voiced[f]) continue;
    const win = [];
    for (let q = f - 4; q <= f + 4; q++) { const k = mod(q, frames); if (voiced[k]) win.push(midi[k]); }
    win.sort((p, q) => p - q);
    const med = win[Math.floor(win.length / 2)];
    let m = midi[f];
    if (Math.abs(m - med) > 8) m += 12 * Math.round((med - m) / 12);
    fixed[f] = m;
  }
  for (let f = 0; f < frames; f++) {
    if (!voiced[f]) continue;
    const win = [];
    for (let q = f - 2; q <= f + 2; q++) { const k = mod(q, frames); if (voiced[k]) win.push(fixed[k]); }
    win.sort((p, q) => p - q);
    midi[f] = win[Math.floor(win.length / 2)];
  }
  // Range per sound.
  const [lo, hi, shiftBy] = mode === 'bass' ? [28, 52, -12] : mode === 'pad' ? [48, 72, 0] : [55, 84, 0];
  for (let f = 0; f < frames; f++) {
    if (!voiced[f]) continue;
    let m = midi[f] + shiftBy;
    while (m < lo) m += 12;
    while (m > hi) m -= 12;
    midi[f] = snap ? Math.round(m) : m;
  }
  // Bridge tiny unvoiced gaps (≤ 56 ms) inside a note.
  const gate = new Float32Array(frames);
  for (let f = 0; f < frames; f++) gate[f] = voiced[f];
  for (let f = 0; f < frames; f++) {
    if (voiced[f]) continue;
    let a = -1, b = -1;
    for (let q = 1; q <= 7; q++) { if (voiced[mod(f - q, frames)]) { a = mod(f - q, frames); break; } }
    for (let q = 1; q <= 7; q++) { if (voiced[mod(f + q, frames)]) { b = mod(f + q, frames); break; } }
    if (a >= 0 && b >= 0) { gate[f] = 1; midi[f] = midi[a]; }
  }
  // Drop pitch blips: a run shorter than 32 ms takes the pitch of the run before it
  // (or after it, at the start of a phrase), so note edges don't chirp.
  const runs = [];
  for (let f = 0; f < frames; f++) {
    if (!gate[f]) continue;
    const r = runs[runs.length - 1];
    if (r && r.end === f - 1 && r.m === midi[f]) r.end = f;
    else runs.push({ start: f, end: f, m: midi[f] });
  }
  for (let k = 0; k < runs.length; k++) {
    const r = runs[k];
    if (r.end - r.start + 1 >= 4) continue;
    const prev = runs[k - 1];
    const next = runs[k + 1];
    const m = prev && prev.end === r.start - 1 ? prev.m : next && next.start === r.end + 1 ? next.m : null;
    if (m != null) { for (let f = r.start; f <= r.end; f++) midi[f] = m; r.m = m; }
  }
  // Hold pitch through silence so glides never start from 0.
  let last = -1;
  for (let f = 0; f < frames * 2; f++) { const k = f % frames; if (gate[k]) last = midi[k]; else if (last >= 0) midi[k] = last; }
  // Count notes: runs of one pitch lasting at least 40 ms.
  let notes = 0;
  let runLen = 0;
  for (let f = 0; f < frames; f++) {
    const same = gate[f] && f > 0 && gate[f - 1] && midi[f] === midi[f - 1];
    runLen = gate[f] ? (same ? runLen + 1 : 1) : 0;
    if (runLen === 5) notes++;
  }
  return { midi, gate, notes, voicedFrames: voiced.reduce((s, v) => s + v, 0) };
}

function blep(t, dt) {
  if (t < dt) { t /= dt; return t + t - t * t - 1; }
  if (t > 1 - dt) { t = (t - 1) / dt; return t * t + t + t + 1; }
  return 0;
}

export function pitchSynth(x, sr, mode, snap = true) {
  const L = x.length;
  const tr = trackPitch(x, sr);
  const { midi, gate, notes, voicedFrames } = notesFrom(tr, mode, snap);
  const out = new Float32Array(L);
  if (!voicedFrames) return { out, notes: 0 };
  const hopS = tr.hopSamples;
  const frames = tr.frames;
  const P = {
    bass: { atk: 0.003, rel: 0.06, glide: 0.02, gateT: 0.008, voices: [[0, 0]], sine: 0.9, saw: 0.45 },
    lead: { atk: 0.004, rel: 0.07, glide: 0.018, gateT: 0.008, voices: [[0, -7], [0, 7]], sine: 0.2, saw: 0.6 },
    pad: { atk: 0.06, rel: 0.35, glide: 0.06, gateT: 0.05, voices: [[0, -9], [0, 9], [7, -6], [7, 6], [12, -4], [12, 4]], sine: 0.15, saw: 0.35 },
  }[mode];
  const ka = Math.exp(-1 / (P.atk * sr));
  const kr = Math.exp(-1 / (P.rel * sr));
  const kg = Math.exp(-1 / (P.glide * sr));
  const kt = Math.exp(-1 / (P.gateT * sr));
  const phases = new Float64Array(P.voices.length);
  let env = 0, g = 0, m = midi[0];
  // Pitch frames are centred on a 30 ms window, so a note "turns on" a little late.
  // Rendering offline lets us look ahead and open the gate on time.
  const look = Math.round(0.012 * sr);
  for (let pass = 0; pass < 2; pass++) {
    for (let i = 0; i < L; i++) {
      const fpos = (i + look) / hopS;
      const f = Math.floor(fpos) % frames;
      const fn = (f + 1) % frames;
      const fr = fpos - Math.floor(fpos);
      const target = gate[f] && gate[fn] && Math.abs(midi[f] - midi[fn]) < 0.01 ? midi[f] : fr < 0.5 ? midi[f] : midi[fn];
      const gt = fr < 0.5 ? gate[f] : gate[fn];
      m = g < 0.02 ? target : target + (m - target) * kg; // no scoop into a note after silence
      g = gt + (g - gt) * kt;
      const a = Math.abs(x[i]);
      env = a > env ? a + (env - a) * ka : a + (env - a) * kr;
      if (pass === 0) continue;
      const amp = env * g;
      if (amp < 1e-5) { out[i] = 0; continue; }
      let s = 0;
      for (let v = 0; v < P.voices.length; v++) {
        const [semi, cents] = P.voices[v];
        const hz = midiToHz(m + semi + cents / 100);
        const dt = hz / sr;
        let ph = phases[v] + dt;
        if (ph >= 1) ph -= 1;
        phases[v] = ph;
        s += P.saw * (2 * ph - 1 - blep(ph, dt)) + P.sine * Math.sin(2 * Math.PI * ph);
      }
      out[i] = (s / P.voices.length) * amp;
    }
    if (pass === 0) phases.fill(0);
  }
  return { out, notes };
}

// ---------------------------------------------------------------- voice processing
export function compress(x, sr, { thresh = 0.3, ratio = 3, attack = 0.004, release = 0.09 } = {}) {
  const p = peak(x);
  if (!p) return x;
  const T = p * thresh;
  const ka = Math.exp(-1 / (attack * sr));
  const kr = Math.exp(-1 / (release * sr));
  const y = new Float32Array(x.length);
  let env = 0;
  for (let pass = 0; pass < 2; pass++) {
    for (let i = 0; i < x.length; i++) {
      const a = Math.abs(x[i]);
      env = a > env ? a + (env - a) * ka : a + (env - a) * kr;
      if (pass === 0) continue;
      const gain = env > T ? Math.pow(env / T, 1 / ratio - 1) : 1;
      y[i] = x[i] * gain;
    }
  }
  return y;
}

export function crush(x, sr) {
  const y = new Float32Array(x.length);
  const hold = Math.max(1, Math.round(sr / 11025));
  const steps = 48;
  let h = 0;
  for (let i = 0; i < x.length; i++) {
    if (i % hold === 0) h = Math.round(x[i] * steps) / steps;
    y[i] = h;
  }
  return y;
}

function blend(inst, voice, amount) {
  const ri = rms(inst);
  if (ri < 1e-5) return { sig: voice, empty: true };
  const rv = rms(voice);
  const vs = rv > 0 ? ri / rv : 0;
  const y = new Float32Array(inst.length);
  for (let i = 0; i < y.length; i++) y[i] = inst[i] * amount + voice[i] * vs * (1 - amount);
  return { sig: y, empty: false };
}

// Everything except the Web Audio chain (filters, reverb, echo).
export function preRender(raw, sr, fx, nudgeMs = 0) {
  const sound = SOUNDS[fx.sound] ? fx.sound : 'raw';
  let x = raw;
  if (nudgeMs) x = shift(x, Math.round((nudgeMs * sr) / 1000));
  const info = { sound };
  let pre;
  if (sound === 'drums' || sound === 'perc') {
    const r = replaceDrums(x, sr, sound);
    info.counts = r.counts;
    info.hits = r.hits;
    const b = blend(r.out, bq(x, 'highpass', 120, 0.707, sr), fx.blend);
    pre = b.sig;
    info.empty = b.empty;
  } else if (sound === 'bass' || sound === 'lead' || sound === 'pad') {
    const r = pitchSynth(x, sr, sound, fx.snap !== false);
    info.notes = r.notes;
    const b = blend(r.out, bq(x, 'highpass', 120, 0.707, sr), fx.blend);
    pre = b.sig;
    info.empty = b.empty;
  } else if (sound === 'vocal') pre = compress(bq(x, 'highpass', 90, 0.707, sr), sr, { thresh: 0.25, ratio: 3.5 });
  else if (sound === 'lofi') pre = crush(compress(x, sr, { thresh: 0.2, ratio: 4 }), sr);
  else if (sound === 'wash') pre = compress(x, sr, { thresh: 0.3, ratio: 2.5, attack: 0.02, release: 0.3 });
  else pre = bq(x, 'highpass', 60, 0.707, sr);
  return { pre, info };
}

export function makeIR(sr, seconds, seed = 3) {
  const n = Math.max(1, Math.round(seconds * sr));
  const r = rng(seed);
  const ir = new Float32Array(n);
  const tau = seconds / 6.9;
  let lp = 0;
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const k = 0.15 + 0.8 * Math.exp(-t / (seconds * 0.5)); // darker as it decays
    lp += k * (r() * 2 - 1 - lp);
    ir[i] = lp * Math.exp(-t / tau) * Math.min(1, t / 0.004);
  }
  return ir;
}

export function finish(y, sound) {
  const target = { drums: 0.13, perc: 0.11, bass: 0.15, lead: 0.11, pad: 0.1, vocal: 0.12, wash: 0.09, lofi: 0.1, raw: 0.12 }[sound] || 0.12;
  const r = rms(y);
  const p = peak(y);
  if (r > 1e-6) {
    const g = Math.min(target / r, 0.92 / p);
    for (let i = 0; i < y.length; i++) y[i] *= g;
  }
  return y;
}
