// Renders a track's sound offline: pure-JS processing in a worker, then a Web Audio
// chain (EQ, saturation, reverb, tempo-synced echo) in an OfflineAudioContext.
// Rendering happens once per change, never while playing, so effects add zero
// latency and can't knock layers out of sync. Loops are rendered several cycles
// in a row and the last cycle kept, so reverb and echo tails wrap round the seam.
import { preRender, makeIR, finish } from './dsp-core.js';

let worker = null;
let seq = 0;
const pending = new Map();

function getWorker() {
  if (worker === null) {
    try {
      worker = new Worker(new URL('./dsp-worker.js', import.meta.url), { type: 'module' });
      worker.onmessage = (e) => {
        const p = pending.get(e.data.id);
        if (!p) return;
        pending.delete(e.data.id);
        if (e.data.error) p.reject(new Error(e.data.error));
        else p.resolve({ pre: e.data.pre, info: e.data.info });
      };
      worker.onerror = () => {
        worker = false;
        for (const p of pending.values()) p.fallback();
        pending.clear();
      };
    } catch {
      worker = false;
    }
  }
  return worker;
}

function runPre(raw, sr, fx, nudge) {
  const w = getWorker();
  if (!w) return Promise.resolve(preRender(raw, sr, fx, nudge));
  return new Promise((resolve, reject) => {
    const id = ++seq;
    const copy = raw.slice();
    pending.set(id, { resolve, reject, fallback: () => { try { resolve(preRender(raw, sr, fx, nudge)); } catch (err) { reject(err); } } });
    w.postMessage({ id, raw: copy, sr, fx: { ...fx }, nudge }, [copy.buffer]);
  });
}

const irCache = new Map();
function irData(sr, seconds) {
  const key = `${sr}:${seconds.toFixed(1)}`;
  if (!irCache.has(key)) irCache.set(key, makeIR(sr, Number(seconds.toFixed(1))));
  return irCache.get(key);
}

function driveCurve(k) {
  const n = 2048;
  const c = new Float32Array(n);
  const norm = Math.tanh(k);
  for (let i = 0; i < n; i++) { const x = (i / (n - 1)) * 2 - 1; c[i] = Math.tanh(k * x) / norm; }
  return c;
}

async function chain(pre, sr, fx, sound, beatDur) {
  const L = pre.length;
  const loopDur = L / sr;
  const space = fx.space || 0;
  const echo = fx.echo || 0;
  const tone = fx.tone ?? 0.5;
  const irLen = space > 0.02 ? 0.6 + space * 2.6 : 0;
  const delay = Math.min(0.8, Math.max(0.15, (beatDur || 0.5) * 0.75));
  const fb = 0.2 + echo * 0.45;
  const echoTail = echo > 0.02 ? delay * (Math.log(0.002) / Math.log(fb)) : 0;
  const tail = Math.max(irLen, echoTail, 0.05);
  const cycles = Math.min(8, Math.max(2, Math.ceil(tail / loopDur) + 1));
  const OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  const ctx = new OAC(1, L * cycles, sr);
  const buf = ctx.createBuffer(1, L * cycles, sr);
  const ch = buf.getChannelData(0);
  for (let c = 0; c < cycles; c++) ch.set(pre, c * L);
  const src = ctx.createBufferSource();
  src.buffer = buf;

  let node = src;
  const add = (n) => { node.connect(n); node = n; return n; };
  const bq = (type, f, q = 0.707, g = 0) => { const b = ctx.createBiquadFilter(); b.type = type; b.frequency.value = f; b.Q.value = q; b.gain.value = g; return b; };
  const drive = (k) => { const w = ctx.createWaveShaper(); w.curve = driveCurve(k); w.oversample = 'none'; return w; };
  let tilt = true;
  switch (sound) {
    case 'drums': add(bq('lowshelf', 90, 0.707, 3)); add(bq('peaking', 3500, 0.9, 2)); add(drive(1.6)); break;
    case 'perc': add(bq('peaking', 400, 1, -2)); add(bq('highshelf', 8000, 0.707, 2)); break;
    case 'bass': add(bq('lowpass', 450 + tone * 1800, 0.9)); add(bq('lowshelf', 80, 0.707, 2)); add(drive(2.2)); tilt = false; break;
    case 'lead': add(bq('lowpass', 1600 + tone * 6500, 1.2)); tilt = false; break;
    case 'pad': add(bq('lowpass', 1100 + tone * 4200, 0.7)); tilt = false; break;
    case 'vocal': add(bq('highpass', 100)); add(bq('peaking', 260, 1, -2)); add(bq('peaking', 3200, 0.9, 3)); add(bq('highshelf', 9000, 0.707, 3)); break;
    case 'wash': add(bq('highpass', 150)); add(bq('lowpass', 1100 + tone * 4500, 0.7)); tilt = false; break;
    case 'lofi': add(bq('highpass', 350)); add(bq('lowpass', 3200, 0.8)); add(bq('peaking', 1500, 0.7, 4)); add(drive(3)); break;
    default: break;
  }
  if (tilt) add(bq('highshelf', 3000, 0.707, (tone - 0.5) * 14));

  const dry = ctx.createGain();
  dry.gain.value = sound === 'wash' ? 0.5 : 1;
  node.connect(dry).connect(ctx.destination);

  if (irLen) {
    const conv = ctx.createConvolver();
    conv.normalize = true;
    const ir = ctx.createBuffer(1, Math.round(irLen * sr), sr);
    ir.copyToChannel(irData(sr, irLen).subarray(0, ir.length), 0);
    conv.buffer = ir;
    const send = ctx.createGain();
    send.gain.value = space * (sound === 'wash' ? 1.4 : 0.8);
    node.connect(send).connect(conv).connect(ctx.destination);
  }
  if (echo > 0.02) {
    const d = ctx.createDelay(2);
    d.delayTime.value = delay;
    const send = ctx.createGain();
    send.gain.value = echo * 0.75;
    const lp = bq('lowpass', 3000);
    const hp = bq('highpass', 300);
    const g = ctx.createGain();
    g.gain.value = fb;
    node.connect(send).connect(d);
    d.connect(lp).connect(hp).connect(g).connect(d);
    const out = ctx.createGain();
    out.gain.value = 0.8;
    d.connect(out).connect(ctx.destination);
  }

  src.start(0);
  const rendered = await ctx.startRendering();
  return rendered.getChannelData(0).slice((cycles - 1) * L, cycles * L);
}

export async function renderTrack(raw, { sr, beatDur, fx, nudge = 0 }) {
  const { pre, info } = await runPre(raw, sr, fx, nudge);
  const out = await chain(pre, sr, fx, info.sound, beatDur);
  finish(out, info.sound);
  return { out, info };
}
