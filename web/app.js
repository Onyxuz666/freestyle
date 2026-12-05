import { Engine, ROLES, COLORS } from './engine.js';
import { SOUNDS, SOUND_ORDER, INSTRUMENTS } from './dsp-core.js';
import * as store from './store.js';
import { encodeWav } from './wav.js';

const $ = (sel) => document.querySelector(sel);
const mod = (a, n) => ((a % n) + n) % n;
const params = new URLSearchParams(location.search);
const loopbackMs = params.has('loopback') ? Number(params.get('loopback')) || 0 : null;
const engine = new Engine({ loopbackMs });
window.freestyle = engine; // handy for debugging and automated timing tests

const HOLD_MS = 220;
const CURRENT_KEY = 'freestyle.current';
const PREFS_KEY = 'freestyle.prefs.v1';
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;

const ui = {
  idea: null,
  clearMode: false,
  presses: new Map(),
  taps: [],
  tapBpm: null,
  tapTimer: 0,
  toastTimer: 0,
  saveTimer: 0,
  dirty: true,
  lastCount: -1,
  trackIndex: -1,
  cal: null,
  calEl: null,
  dpr: Math.max(1, Math.min(3, window.devicePixelRatio || 1)),
};

// ---------------------------------------------------------------- helpers
const fmtDate = (t) => new Date(t).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const autoTitle = (t) => `Idea · ${fmtDate(t)}`;
const newId = () => 'i' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

function readPrefs() {
  try { return JSON.parse(localStorage.getItem(PREFS_KEY)) || {}; } catch { return {}; }
}
function writePrefs(patch) {
  try { localStorage.setItem(PREFS_KEY, JSON.stringify({ ...readPrefs(), ...patch })); } catch { /* private mode */ }
}
function rememberTiming() {
  writePrefs({ free: engine.free, bpm: Math.round(engine.bpm), bars: engine.bars, beatsPerBar: engine.beatsPerBar });
}

function toast(msg, ms = 2600) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(ui.toastTimer);
  ui.toastTimer = setTimeout(() => t.classList.remove('show'), ms);
}

function sizeCanvas(c) {
  const r = c.getBoundingClientRect();
  const w = Math.max(1, Math.round(r.width * ui.dpr));
  const h = Math.max(1, Math.round(r.height * ui.dpr));
  if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
}

// ---------------------------------------------------------------- pads
const padsEl = $('#pads');
const pads = ROLES.map((role, i) => {
  const slot = document.createElement('div');
  slot.className = 'slot';
  slot.style.setProperty('--c', COLORS[i]);
  const el = document.createElement('button');
  el.className = 'pad';
  el.innerHTML = `<canvas aria-hidden="true"></canvas><span class="pad-text"><span class="pad-name"><b>0${i + 1}</b>${role}</span><span class="pad-state">Hold to record</span></span>`;
  const edit = document.createElement('button');
  edit.className = 'pad-edit';
  edit.setAttribute('aria-label', `${role}: sound and effects`);
  edit.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h9M17 7h3M4 17h3M11 17h9"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="17" r="2"/></svg>';
  edit.addEventListener('click', () => openTrack(i));
  slot.append(el, edit);
  padsEl.append(slot);
  const canvas = el.querySelector('canvas');
  el.addEventListener('pointerdown', (e) => onPadDown(e, i));
  el.addEventListener('pointerup', onPadUp);
  el.addEventListener('pointercancel', onPadUp);
  el.addEventListener('contextmenu', (e) => e.preventDefault());
  el.addEventListener('keydown', (e) => onPadKey(e, i));
  el.addEventListener('keyup', (e) => onPadKey(e, i));
  return { el, canvas, ctx: canvas.getContext('2d'), stateEl: el.querySelector('.pad-state') };
});

function onPadDown(e, i) {
  if (!engine.ready || e.button > 0) return;
  e.preventDefault();
  try { pads[i].el.setPointerCapture(e.pointerId); } catch { /* ignore */ }
  const tr = engine.tracks[i];
  if (ui.clearMode) {
    if (tr.data) { engine.clearTrack(i); toast(`${tr.role} cleared · Undo brings it back`); }
    setClearMode(false);
    return;
  }
  const busy = !!engine.take || [...ui.presses.values()].some((p) => p.started || p.i === i);
  const press = { i, t: e.timeStamp, filled: !!tr.data, started: false, tapOnly: busy, timer: 0 };
  ui.presses.set(e.pointerId, press);
  if (!press.tapOnly) {
    if (!press.filled) press.started = engine.beginTake(i, press.t);
    else {
      press.timer = setTimeout(() => {
        if (ui.presses.get(e.pointerId) === press && !engine.take) {
          press.started = engine.beginTake(i, press.t);
          renderPads();
        }
      }, HOLD_MS);
    }
  }
  renderPads();
}

function onPadUp(e) {
  const press = ui.presses.get(e.pointerId);
  if (!press) return;
  ui.presses.delete(e.pointerId);
  clearTimeout(press.timer);
  const dur = e.timeStamp - press.t;
  if (!press.started) {
    if (press.filled && dur < 700) engine.toggleMute(press.i);
    renderPads();
    return;
  }
  if (!press.filled && dur < 160) {
    engine.cancelTake();
    toast('Hold to record · let go to loop');
    renderPads();
    return;
  }
  engine.endTake(e.timeStamp).then(onTakeResult);
  renderPads();
}

// Keyboard: hold Space/Enter on a focused pad = hold to record.
function onPadKey(e, i) {
  if (e.key !== ' ' && e.key !== 'Enter') return;
  e.preventDefault();
  if (e.repeat) return;
  const fake = { pointerId: 'key', timeStamp: e.timeStamp, button: 0, preventDefault() {} };
  if (e.type === 'keydown') onPadDown(fake, i);
  else onPadUp(fake);
}

function onTakeResult(r) {
  if (!r) return;
  if (r.ok && r.free) {
    const s = r.seconds.toFixed(1);
    toast(`Loop set · ${s} s${r.snapped === 'both' ? ', locked to your hits' : ''}. Hold another pad to layer, tap a pad to mute it.`, 4200);
  } else if (r.ok && r.alignedMs && Math.abs(r.alignedMs) >= 6) toast(`Locked to the groove: moved ${Math.abs(r.alignedMs)} ms ${r.alignedMs < 0 ? 'earlier' : 'later'}`, 3000);
  else if (r.ok && r.trimmed) toast(`Kept one full loop (${engine.bars} bar${engine.bars > 1 ? 's' : ''})`);
  else if (r.ok && !r.overdub && engine.tracks.filter((t) => t.data).length === 1) toast('Looped. Hold another pad to layer, tap a pad to mute it.', 3600);
  else if (!r.ok && r.reason === 'countin') toast('Let go during the count-in, so nothing was recorded');
  else if (!r.ok && r.reason === 'short') toast('Too short for a loop. Hold for the whole phrase.');
}

function setClearMode(on) {
  ui.clearMode = on && engine.hasContent;
  document.body.classList.toggle('clear-mode', ui.clearMode);
  $('#clearBtn').setAttribute('aria-pressed', String(ui.clearMode));
  renderPads();
}

// ---------------------------------------------------------------- rendering (DOM)
function padStateText(i, countIn) {
  const tr = engine.tracks[i];
  const take = engine.take && engine.take.track === i ? engine.take : null;
  if (take) {
    if (take.released) return 'Locking in…';
    if (countIn > 0) return `Count-in · ${countIn}`;
    return 'Recording';
  }
  if (ui.clearMode && tr.data) return 'Tap to clear';
  const sound = (SOUNDS[tr.fx.sound] || SOUNDS.raw).label;
  if (tr.data) {
    if (tr.muted) return 'Muted';
    if (tr.rendering && !tr.play) return 'Processing…';
    return sound;
  }
  return 'Hold to record';
}

function renderPads() {
  const pos = engine.ready ? engine.position() : { countIn: 0 };
  pads.forEach((p, i) => {
    const tr = engine.tracks[i];
    const take = engine.take && engine.take.track === i ? engine.take : null;
    const pending = [...ui.presses.values()].some((x) => x.i === i && !x.started && !x.tapOnly && x.filled);
    const counting = take && !take.released && pos.countIn > 0;
    p.el.classList.toggle('is-filled', !!tr.data);
    p.el.classList.toggle('is-muted', !!tr.data && tr.muted);
    p.el.classList.toggle('is-pending', pending);
    p.el.classList.toggle('is-count', !!counting);
    p.el.classList.toggle('is-rec', !!take && !take.released && !counting);
    p.el.classList.toggle('is-resolving', !!take && take.released);
    const text = padStateText(i, pos.countIn);
    if (p.stateEl.textContent !== text) p.stateEl.textContent = text;
    p.el.setAttribute('aria-label', `${tr.role}: ${text}`);
  });
  ui.dirty = true;
}

function metaText() {
  if (engine.free) {
    if (!engine.hasContent) return 'Free loop';
    return `${engine.loopDur.toFixed(1)} s loop · ≈${Math.round(engine.bpm)} BPM`;
  }
  return `${Math.round(engine.bpm)} BPM · ${engine.beatsPerBar}/4 · ${engine.bars} bar${engine.bars > 1 ? 's' : ''}`;
}

function hintText() {
  if (!engine.ready) return '';
  if (engine.take) {
    if (engine.take.released) return '';
    if (engine.take.free) return 'Let go where the phrase ends';
    return 'Let go to loop';
  }
  if (engine.free && !engine.hasContent) return 'Hold any pad, play your idea, let go where it ends';
  if (!engine.free && !engine.locked) return 'Tap the beat on the circle to set the tempo';
  if (!engine.playing) return 'Press play, or hold a pad to add a layer';
  return '';
}

function isSynced() { return ['calibrated', 'clap', 'manual'].includes(engine.latencySource); }

function renderHeader() {
  $('#syncChip').hidden = !engine.ready || isSynced();
  $('#title').textContent = ui.idea ? ui.idea.title : 'New idea';
  $('#meta').textContent = metaText();
  $('#notesDot').hidden = !(ui.idea && ui.idea.notes && ui.idea.notes.trim());
  $('#fieldHint').textContent = hintText();
}

function renderBar() {
  const play = $('#playBtn');
  play.classList.toggle('is-playing', engine.playing);
  play.querySelector('span').textContent = engine.playing ? 'Stop' : 'Play';
  play.setAttribute('aria-label', engine.playing ? 'Stop' : 'Play');
  $('#clickBtn').setAttribute('aria-pressed', String(engine.metronome));
  $('#undoBtn').disabled = engine.undoStack.length === 0;
  $('#clearBtn').disabled = !engine.hasContent;
  $('#shareBtn').disabled = !engine.hasContent;
  if (!engine.hasContent && ui.clearMode) setClearMode(false);
}

function renderAll() {
  renderPads();
  renderHeader();
  renderBar();
  if ($('#settings').open) renderSettings();
  if ($('#track').open) renderTrackSheet();
}

// ---------------------------------------------------------------- track sheet
const chipsEl = $('#soundChips');
for (const key of SOUND_ORDER) {
  const b = document.createElement('button');
  b.className = 'chip';
  b.dataset.v = key;
  b.setAttribute('role', 'radio');
  b.textContent = SOUNDS[key].label;
  chipsEl.append(b);
}

function openTrack(i) {
  if (!engine.ready) return;
  ui.trackIndex = i;
  renderTrackSheet();
  $('#track').showModal();
}

function trackInfoText(tr) {
  const fx = tr.fx;
  if (!tr.data) return 'Pick a sound now or later. Changing it after recording is instant.';
  if (tr.rendering) return 'Processing…';
  const info = tr.info || {};
  if (info.error) return 'Couldn’t process this one, so you’re hearing it as recorded.';
  if (info.empty) return fx.sound === 'drums' || fx.sound === 'perc'
    ? 'Didn’t hear clear hits, so you’re hearing your voice. Try short, punchy sounds: b, k, ts.'
    : 'Didn’t hear clear notes, so you’re hearing your voice. Try humming steady “mmm” or “doo” notes.';
  if (info.counts) {
    const c = info.counts;
    return `Heard ${c.kick} kick${c.kick === 1 ? '' : 's'}, ${c.snare} snare${c.snare === 1 ? '' : 's'}, ${c.hat + c.open} hat${c.hat + c.open === 1 ? '' : 's'}.`;
  }
  if (info.notes != null) return 'Heard your notes and snapped them to pitch.';
  return '';
}

function renderTrackSheet() {
  const i = ui.trackIndex;
  if (i < 0) return;
  const tr = engine.tracks[i];
  const fx = tr.fx;
  const title = $('#trackTitle');
  title.textContent = `0${i + 1} ${tr.role}`;
  title.style.color = tr.color;
  for (const b of chipsEl.children) b.setAttribute('aria-checked', String(b.dataset.v === fx.sound));
  $('#soundNote').textContent = (SOUNDS[fx.sound] || SOUNDS.raw).note;
  $('#soundInfo').textContent = trackInfoText(tr);
  const inst = INSTRUMENTS.has(fx.sound);
  $('#blendRow').hidden = !inst;
  $('#snapRow').hidden = !['bass', 'lead', 'pad'].includes(fx.sound);
  const setVal = (id, v) => { const el = $(id); if (document.activeElement !== el) el.value = String(v); };
  setVal('#fxBlend', fx.blend);
  setVal('#fxSpace', fx.space);
  setVal('#fxEcho', fx.echo);
  setVal('#fxTone', fx.tone);
  setVal('#fxVol', tr.volume);
  $('#fxSnap').checked = fx.snap !== false;
  $('#nudgeOut').textContent = `${tr.nudge > 0 ? '+' : ''}${tr.nudge} ms`;
  $('#alignNote').textContent = tr.aligned
    ? `When you recorded it, this layer was moved ${Math.abs(tr.aligned)} ms ${tr.aligned < 0 ? 'earlier' : 'later'} to match the groove.`
    : 'Nudge by ear if it feels ahead (−) or behind (+).';
  $('#trackClear').disabled = !tr.data;
}

chipsEl.addEventListener('click', (e) => {
  const b = e.target.closest('.chip');
  if (!b || ui.trackIndex < 0) return;
  engine.setTrackFx(ui.trackIndex, { sound: b.dataset.v });
});
for (const [id, key] of [['#fxBlend', 'blend'], ['#fxSpace', 'space'], ['#fxEcho', 'echo'], ['#fxTone', 'tone']]) {
  $(id).addEventListener('input', (e) => engine.setTrackFx(ui.trackIndex, { [key]: Number(e.target.value) }));
}
$('#fxSnap').addEventListener('change', (e) => engine.setTrackFx(ui.trackIndex, { snap: e.target.checked }));
$('#fxVol').addEventListener('input', (e) => engine.setTrackVolume(ui.trackIndex, Number(e.target.value)));
$('#nudgeEarlier').addEventListener('click', () => engine.setTrackNudge(ui.trackIndex, engine.tracks[ui.trackIndex].nudge - 5));
$('#nudgeLater').addEventListener('click', () => engine.setTrackNudge(ui.trackIndex, engine.tracks[ui.trackIndex].nudge + 5));
$('#trackClear').addEventListener('click', () => {
  const tr = engine.tracks[ui.trackIndex];
  if (!tr.data) return;
  engine.clearTrack(ui.trackIndex);
  $('#track').close();
  toast(`${tr.role} cleared · Undo brings it back`);
});

// ---------------------------------------------------------------- rendering (canvas)
const fieldCanvas = $('#field');
const fx = fieldCanvas.getContext('2d');

function circle(ctx, x, y, r) { ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); }

function drawField(pos) {
  const d = ui.dpr;
  const W = fieldCanvas.width;
  const H = fieldCanvas.height;
  fx.clearRect(0, 0, W, H);
  const cx = W / 2;
  const cy = H / 2 - 8 * d;
  const R = Math.min(W, H - 26 * d) / 2 - 8 * d;
  if (R < 24 * d) return;
  const B = engine.beatsPerLoop;
  const bpb = engine.beatsPerBar;
  const take = engine.take;
  const freeRec = take && take.free && !take.released;
  const showGrid = !engine.free;

  fx.lineWidth = 1 * d;
  fx.strokeStyle = '#2b3328';
  circle(fx, cx, cy, R);
  fx.stroke();

  // Layers: each track's loop drawn as a ring of radial strokes (louder = longer).
  const filled = engine.tracks.filter((t) => t.env);
  const inner = R * 0.38;
  const outer = R * 0.92;
  if (filled.length) {
    const band = (outer - inner) / Math.max(filled.length, 2);
    filled.forEach((t, k) => {
      const r0 = inner + band * k + band * 0.12;
      const amp = band * 0.85;
      const n = t.env.length;
      fx.strokeStyle = t.color;
      fx.globalAlpha = t.muted ? 0.15 : 0.9;
      fx.lineWidth = Math.max(1 * d, Math.min(2.6 * d, ((2 * Math.PI * r0) / n) * 0.55));
      fx.beginPath();
      for (let j = 0; j < n; j++) {
        const a = -Math.PI / 2 + (2 * Math.PI * j) / n;
        const r1 = r0 + Math.max(0.8 * d, t.env[j] * amp);
        fx.moveTo(cx + Math.cos(a) * r0, cy + Math.sin(a) * r0);
        fx.lineTo(cx + Math.cos(a) * r1, cy + Math.sin(a) * r1);
      }
      fx.stroke();
    });
    fx.globalAlpha = 1;
  }

  // Beat ticks (fixed-grid mode, or a free loop with the click on).
  if ((showGrid || (engine.hasContent && engine.metronome)) && B <= 64) {
    for (let b = 0; b < B; b++) {
      const a = -Math.PI / 2 + (2 * Math.PI * b) / B;
      const isBar = b % bpb === 0;
      const lit = pos.playing && !pos.countIn && b <= pos.beat;
      const len = (isBar ? 11 : 6) * d;
      fx.strokeStyle = lit ? (isBar ? '#c7f878' : '#8fb35a') : isBar ? '#4b5646' : '#343d31';
      fx.lineWidth = (isBar ? 2.6 : 1.6) * d;
      fx.beginPath();
      fx.moveTo(cx + Math.cos(a) * (R - len), cy + Math.sin(a) * (R - len));
      fx.lineTo(cx + Math.cos(a) * (R + 2 * d), cy + Math.sin(a) * (R + 2 * d));
      fx.stroke();
    }
  }

  // Recording arc for a layer take.
  if (take && !take.free && !take.released && pos.playing && !pos.countIn) {
    const now = engine.audibleTime();
    const from = Math.max(take.press, engine.origin);
    const span = Math.min(1, (now - from) / engine.loopDur);
    const a0 = -Math.PI / 2 + 2 * Math.PI * mod((from - engine.origin) / engine.loopDur, 1);
    fx.strokeStyle = '#ff5a4f';
    fx.lineWidth = 5 * d;
    fx.lineCap = 'round';
    fx.beginPath();
    fx.arc(cx, cy, R, a0, a0 + 2 * Math.PI * span);
    fx.stroke();
    fx.lineCap = 'butt';
  }
  if (freeRec) {
    const el = engine.audibleTime() - take.press;
    fx.strokeStyle = '#ff5a4f';
    fx.globalAlpha = 0.55 + 0.45 * Math.abs(Math.sin(el * Math.PI));
    fx.lineWidth = 4 * d;
    circle(fx, cx, cy, R);
    fx.stroke();
    fx.globalAlpha = 1;
  }

  // Playhead.
  if (pos.playing && !pos.countIn) {
    const a = -Math.PI / 2 + 2 * Math.PI * pos.phase;
    fx.strokeStyle = '#f2f5ec';
    fx.lineWidth = 2 * d;
    fx.beginPath();
    fx.moveTo(cx + Math.cos(a) * inner * 0.82, cy + Math.sin(a) * inner * 0.82);
    fx.lineTo(cx + Math.cos(a) * (R + 3 * d), cy + Math.sin(a) * (R + 3 * d));
    fx.stroke();
    fx.fillStyle = '#f2f5ec';
    circle(fx, cx + Math.cos(a) * R, cy + Math.sin(a) * R, 4 * d);
    fx.fill();
  }

  // Centre: pulse + the one number that matters right now.
  const pulse = pos.playing && pos.sinceBeat != null && (showGrid || engine.metronome) ? Math.exp(-pos.sinceBeat / 0.11) : 0;
  const loopPulse = pos.playing && !pos.countIn ? Math.exp(-(pos.phase * engine.loopDur) / 0.15) : 0;
  const down = pos.playing && !pos.countIn && pos.beat % bpb === 0;
  const cr = inner * 0.74 * (1 + (reduceMotion ? 0 : 0.06 * Math.max(pulse, loopPulse)));
  fx.fillStyle = '#161b14';
  circle(fx, cx, cy, cr);
  fx.fill();
  fx.lineWidth = (1.5 + 2 * Math.max(pulse * (down ? 1 : 0.5), loopPulse)) * d;
  fx.strokeStyle = freeRec || (take && !take.released && !pos.countIn) ? '#ff5a4f' : pos.countIn ? '#ffc857' : down || loopPulse > 0.2 ? '#c7f878' : '#3a4436';
  circle(fx, cx, cy, cr);
  fx.stroke();

  let big = '';
  let small = '';
  let bigColor = '#f2f5ec';
  if (freeRec) {
    big = (engine.audibleTime() - take.press).toFixed(1);
    small = 'REC';
    bigColor = '#ffd0cc';
  } else if (pos.countIn) {
    big = String(pos.countIn);
    small = 'COUNT-IN';
    bigColor = '#ffc857';
  } else if (ui.tapBpm) {
    big = String(ui.tapBpm);
    small = 'TAP TEMPO';
    bigColor = '#c7f878';
  } else if (pos.playing && showGrid) {
    big = String((pos.beat % bpb) + 1);
    small = `BAR ${Math.floor(pos.beat / bpb) + 1} / ${engine.bars}`;
    if (down) bigColor = '#c7f878';
  } else if (pos.playing) {
    big = `${(pos.phase * engine.loopDur).toFixed(1)}`;
    small = `OF ${engine.loopDur.toFixed(1)} S`;
  } else if (!engine.free && !engine.locked) {
    big = String(Math.round(engine.bpm));
    small = 'BPM · TAP';
  } else if (engine.free && !engine.hasContent) {
    big = '∞';
    small = 'FREE LOOP';
  } else {
    big = '❚❚';
    small = 'STOPPED';
  }
  fx.textAlign = 'center';
  fx.textBaseline = 'middle';
  fx.fillStyle = bigColor;
  const bigSize = Math.round(Math.min(cr * 0.62, 40 * d));
  fx.font = `700 ${bigSize}px -apple-system, BlinkMacSystemFont, system-ui, sans-serif`;
  fx.fillText(big, cx, cy - cr * 0.08);
  fx.fillStyle = '#9ba592';
  fx.font = `600 ${Math.round(Math.max(9 * d, bigSize * 0.26))}px -apple-system, BlinkMacSystemFont, system-ui, sans-serif`;
  fx.fillText(small, cx, cy + cr * 0.45);
}

function drawPad(i, pos) {
  const p = pads[i];
  const c = p.canvas;
  const x = p.ctx;
  const d = ui.dpr;
  const W = c.width;
  const cx = W / 2;
  const r = W / 2 - 3 * d;
  x.clearRect(0, 0, W, c.height);
  const tr = engine.tracks[i];
  const take = engine.take && engine.take.track === i && !engine.take.released ? engine.take : null;

  x.lineWidth = 1.5 * d;
  x.strokeStyle = tr.data ? tr.color : '#3a4436';
  x.globalAlpha = tr.data ? (tr.muted ? 0.3 : 0.45) : 1;
  circle(x, cx, cx, r);
  x.stroke();
  x.globalAlpha = 1;

  if (tr.env) {
    const n = tr.env.length;
    x.strokeStyle = tr.color;
    x.globalAlpha = tr.muted ? 0.3 : 0.95;
    x.lineWidth = 1.2 * d;
    x.beginPath();
    for (let j = 0; j < n; j += 3) {
      const a = -Math.PI / 2 + (2 * Math.PI * j) / n;
      const r0 = r * 0.42;
      const r1 = r0 + Math.max(0.6 * d, tr.env[j] * r * 0.5);
      x.moveTo(cx + Math.cos(a) * r0, cx + Math.sin(a) * r0);
      x.lineTo(cx + Math.cos(a) * r1, cx + Math.sin(a) * r1);
    }
    x.stroke();
    x.globalAlpha = 1;
  } else if (!take) {
    x.strokeStyle = '#4b5646';
    x.lineWidth = 2 * d;
    x.beginPath();
    x.moveTo(cx - r * 0.28, cx); x.lineTo(cx + r * 0.28, cx);
    x.moveTo(cx, cx - r * 0.28); x.lineTo(cx, cx + r * 0.28);
    x.stroke();
  }

  if (take) {
    x.fillStyle = pos.countIn ? '#ffc857' : '#ff5a4f';
    circle(x, cx, cx, r * (pos.countIn ? 0.22 : 0.3));
    x.fill();
    x.strokeStyle = x.fillStyle;
    x.lineWidth = 3 * d;
    circle(x, cx, cx, r);
    x.stroke();
  }

  if (pos.playing && !pos.countIn && tr.data) {
    const a = -Math.PI / 2 + 2 * Math.PI * pos.phase;
    x.fillStyle = tr.muted ? '#667060' : '#f2f5ec';
    circle(x, cx + Math.cos(a) * r, cx + Math.sin(a) * r, 2.6 * d);
    x.fill();
  }
}

function frame() {
  requestAnimationFrame(frame);
  if (!engine.ready) return;
  drawCalibration();
  const pos = engine.position();
  if (!(pos.playing || engine.take || ui.dirty || ui.tapBpm)) return;
  ui.dirty = false;
  drawField(pos);
  for (let i = 0; i < pads.length; i++) drawPad(i, pos);
  if (engine.take && pos.countIn !== ui.lastCount) { ui.lastCount = pos.countIn; renderPads(); }
}

const ro = new ResizeObserver(() => {
  sizeCanvas(fieldCanvas);
  pads.forEach((p) => sizeCanvas(p.canvas));
  ui.dirty = true;
});
ro.observe(fieldCanvas);
pads.forEach((p) => ro.observe(p.canvas));

// ---------------------------------------------------------------- tap tempo
fieldCanvas.addEventListener('pointerdown', (e) => {
  if (!engine.ready || engine.locked || engine.free || engine.take) return;
  const t = e.timeStamp;
  ui.taps = ui.taps.filter((x) => t - x < 2200).slice(-5);
  ui.taps.push(t);
  if (ui.taps.length >= 2) {
    const gaps = [];
    for (let k = 1; k < ui.taps.length; k++) gaps.push(ui.taps[k] - ui.taps[k - 1]);
    const avg = gaps.reduce((a, b) => a + b, 0) / gaps.length;
    ui.tapBpm = Math.max(50, Math.min(220, Math.round(60000 / avg)));
  }
  clearTimeout(ui.tapTimer);
  ui.tapTimer = setTimeout(() => {
    if (ui.tapBpm && !engine.locked) { engine.setTiming({ bpm: ui.tapBpm }); rememberTiming(); }
    ui.tapBpm = null;
    ui.taps = [];
    ui.dirty = true;
  }, 1300);
  ui.dirty = true;
});

// ---------------------------------------------------------------- toolbar
$('#playBtn').addEventListener('click', () => {
  if (!engine.ready) return;
  if (engine.playing) { if (engine.take && !engine.take.released) engine.cancelTake(); engine.stop(); return; }
  if (engine.freeFirstTake) { toast('Hold a pad to start your first loop'); return; }
  engine.start({ countIn: false });
});
$('#clickBtn').addEventListener('click', () => {
  engine.metronome = !engine.metronome;
  if (engine.free && !engine.hasContent && engine.metronome) toast('The click will follow your first loop');
  engine.emit('change', { edited: true });
});
$('#undoBtn').addEventListener('click', () => { if (!engine.undo()) toast('Nothing to undo'); });
$('#clearBtn').addEventListener('click', () => {
  setClearMode(!ui.clearMode);
  if (ui.clearMode) toast('Tap the track to clear');
});
$('#shareBtn').addEventListener('click', shareAudio);
$('#settingsBtn').addEventListener('click', openSettings);
$('#titleBtn').addEventListener('click', openSettings);
$('#ideasBtn').addEventListener('click', openIdeas);
$('#notesBtn').addEventListener('click', openNotes);

function shareAudio() {
  if (!engine.hasContent) { toast('Record something first'); return; }
  const { samples, sampleRate } = engine.mixdown(16);
  const blob = encodeWav(samples, sampleRate);
  const base = (ui.idea?.title || 'Freestyle idea').replace(/[^\p{L}\p{N} ._-]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 60) || 'Freestyle idea';
  const name = `${base}.wav`;
  const file = new File([blob], name, { type: 'audio/wav' });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    navigator.share({ files: [file], title: ui.idea?.title || 'Freestyle idea' }).catch((err) => {
      if (err.name !== 'AbortError') download(blob, name);
    });
    return;
  }
  download(blob, name);
}
function download(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
  toast('Saved as audio');
}

// ---------------------------------------------------------------- dialogs
for (const dlg of document.querySelectorAll('dialog')) {
  dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); });
  dlg.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => dlg.close()));
}

function openSettings() {
  renderSettings();
  $('#settings').showModal();
}

function renderSettings() {
  const locked = engine.locked;
  const loopVal = engine.free ? 'free' : String(engine.bars);
  for (const b of $('#loopSeg').children) { b.setAttribute('aria-checked', String(b.dataset.v === loopVal)); b.disabled = locked; }
  for (const b of $('#meterSeg').children) { b.setAttribute('aria-checked', String(Number(b.dataset.v) === engine.beatsPerBar)); b.disabled = locked; }
  $('#loopNote').textContent = engine.free
    ? locked
      ? `This loop is ${engine.loopDur.toFixed(2)} s long (about ${Math.round(engine.bpm)} BPM). Every layer locks to it.`
      : 'Free: no click, no tempo to set. Your first recording sets the loop length and every layer locks to it.'
    : 'Fixed: a click and count-in keep you on a grid. Tap the circle to set the tempo by feel.';
  $('#tempoRow').hidden = engine.free;
  $('#tempoOut').textContent = String(Math.round(engine.bpm));
  $('#tempoDown').disabled = locked;
  $('#tempoUp').disabled = locked;
  $('#lockNote').hidden = !locked;
  $('#countIn').checked = engine.countIn;
  $('#clickVol').value = String(engine.clickLevel);
  $('#boost').value = String(engine.inputBoost);
  const ms = Math.round(engine.latency * 1000);
  const src = { calibrated: 'measured', clap: 'measured', estimated: 'not measured yet', manual: 'adjusted', default: 'not measured yet' }[engine.latencySource] || '';
  $('#autoAlign').checked = engine.autoAlign;
  $('#latOut').textContent = `${ms} ms · ${src}`;
  $('#latRange').value = String(ms);
  $('#installNote').textContent = standalone
    ? ''
    : 'Tip: in Safari, tap Share → Add to Home Screen. Freestyle then opens full-screen like an app, and your ideas are kept safe. (Safari can clear data for websites you haven’t opened in a while.)';
}

$('#loopSeg').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b || engine.locked) return;
  if (b.dataset.v === 'free') { engine.setTiming({ free: true }); engine.metronome = false; }
  else { engine.setTiming({ free: false, bars: Number(b.dataset.v) }); engine.metronome = true; }
  rememberTiming();
  engine.emit('change', { edited: true });
});
$('#meterSeg').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b || engine.locked) return;
  engine.setTiming({ beatsPerBar: Number(b.dataset.v) });
  rememberTiming();
});
$('#tempoDown').addEventListener('click', () => { engine.setTiming({ bpm: Math.round(engine.bpm) - 1 }); rememberTiming(); });
$('#tempoUp').addEventListener('click', () => { engine.setTiming({ bpm: Math.round(engine.bpm) + 1 }); rememberTiming(); });
$('#countIn').addEventListener('change', (e) => { engine.countIn = e.target.checked; writePrefs({ countIn: engine.countIn }); engine.emit('change', { edited: true }); });
$('#clickVol').addEventListener('input', (e) => { engine.setClickLevel(Number(e.target.value)); writePrefs({ clickLevel: engine.clickLevel }); });
$('#boost').addEventListener('input', (e) => { engine.inputBoost = Number(e.target.value); writePrefs({ inputBoost: engine.inputBoost }); });
$('#latRange').addEventListener('input', (e) => { engine.setLatency(Number(e.target.value) / 1000, 'manual'); });
$('#syncAgainBtn').addEventListener('click', () => runSync($('#syncAgainBtn'), $('#syncAgainResult'), 'clap'));
$('#speakerAgainBtn').addEventListener('click', () => runSync($('#speakerAgainBtn'), $('#syncAgainResult'), 'speaker'));
$('#autoAlign').addEventListener('change', (e) => { engine.autoAlign = e.target.checked; writePrefs({ autoAlign: engine.autoAlign }); });

async function runSync(btn, out, kind = 'clap') {
  const label = btn.textContent;
  btn.disabled = true;
  btn.textContent = kind === 'clap' ? 'Listen, then clap…' : 'Listening…';
  out.textContent = '';
  out.classList.remove('bad');
  ui.calEl = out;
  try {
    const r = kind === 'clap' ? await engine.calibrateClap() : await engine.calibrate();
    out.textContent = kind === 'clap'
      ? `Synced: ${r.ms} ms delay on this setup. Run it again if you switch headphones.`
      : `Synced: ${r.ms} ms delay on the speaker. Use the clap check once you plug headphones in.`;
    renderAll();
    return true;
  } catch (err) {
    out.textContent = err.message;
    out.classList.add('bad');
    return false;
  } finally {
    ui.cal = null;
    ui.calEl = null;
    btn.disabled = false;
    btn.textContent = label;
  }
}

engine.addEventListener('calibrating', (e) => { ui.cal = e.detail; });
function drawCalibration() {
  if (!ui.cal || !ui.calEl || !engine.ready) return;
  const { t0, gap, lead, claps } = ui.cal;
  const i = Math.floor((engine.audibleTime() - t0) / gap);
  let text;
  if (i < 0) text = 'Get ready…';
  else if (i < lead) text = `Listen… ${'●'.repeat(i + 1)}${'○'.repeat(lead - i - 1)}`;
  else if (i < lead + claps) text = `Clap! ${i - lead + 1} / ${claps}`;
  else text = 'Measuring…';
  if (ui.calEl.textContent !== text) ui.calEl.textContent = text;
}

// Ideas library
async function openIdeas() {
  await saveNow();
  await renderIdeas();
  $('#ideas').showModal();
}

async function renderIdeas() {
  let list = [];
  try { list = await store.listIdeas(); } catch { /* storage unavailable */ }
  const ul = $('#ideaList');
  ul.replaceChildren();
  $('#ideasEmpty').hidden = list.length > 0;
  for (const it of list) {
    const li = document.createElement('li');
    const open = document.createElement('button');
    open.className = 'idea-open' + (ui.idea && it.id === ui.idea.id ? ' current' : '');
    const strong = document.createElement('strong');
    strong.textContent = it.title;
    const sub = document.createElement('span');
    const sw = document.createElement('span');
    sw.className = 'swatches';
    for (const c of it.colors || []) { const dot = document.createElement('i'); dot.style.background = c; sw.append(dot); }
    const timing = it.layers ? (it.free ? `${(it.seconds || 0).toFixed(1)} s loop` : `${Math.round(it.bpm)} BPM · ${it.bars} bar${it.bars > 1 ? 's' : ''}`) : 'no audio yet';
    sub.append(sw, `${it.layers || 0} layer${it.layers === 1 ? '' : 's'} · ${timing}${it.notes && it.notes.trim() ? ' · notes' : ''} · ${fmtDate(it.updated)}`);
    open.append(strong, sub);
    open.addEventListener('click', async () => { await openIdea(it.id); $('#ideas').close(); });
    const del = document.createElement('button');
    del.className = 'idea-del';
    del.setAttribute('aria-label', `Delete ${it.title}`);
    del.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>';
    del.addEventListener('click', async () => {
      if (!(await confirmDialog(`Delete “${it.title}”? This can’t be undone.`))) return;
      await store.deleteIdea(it.id);
      if (ui.idea && it.id === ui.idea.id) newIdea();
      renderIdeas();
    });
    li.append(open, del);
    ul.append(li);
  }
}

$('#newIdeaBtn').addEventListener('click', async () => {
  await saveNow();
  newIdea();
  $('#ideas').close();
  toast('New idea');
});

// Notes
function openNotes() {
  $('#ideaTitle').value = ui.idea.title;
  $('#ideaNotes').value = ui.idea.notes || '';
  $('#notes').showModal();
}
$('#ideaTitle').addEventListener('input', (e) => {
  const v = e.target.value.trim();
  ui.idea.title = v || autoTitle(ui.idea.created);
  ui.idea.titled = !!v;
  renderHeader();
  scheduleSave();
});
$('#ideaNotes').addEventListener('input', (e) => { ui.idea.notes = e.target.value; renderHeader(); scheduleSave(); });
$('#notes').addEventListener('close', () => saveNow());

function confirmDialog(text, yes = 'Delete') {
  return new Promise((resolve) => {
    const d = $('#confirm');
    $('#confirmText').textContent = text;
    $('#confirmYes').textContent = yes;
    const finish = (v) => { resolve(v); if (d.open) d.close(); };
    $('#confirmYes').onclick = () => finish(true);
    $('#confirmNo').onclick = () => finish(false);
    d.onclose = () => resolve(false);
    d.showModal();
  });
}

// ---------------------------------------------------------------- ideas lifecycle
function templateFromPrefs() {
  const p = readPrefs();
  const free = p.free ?? true;
  return {
    free, bpm: p.bpm ?? 96, bars: p.bars ?? 2, beatsPerBar: p.beatsPerBar ?? 4,
    countIn: p.countIn ?? true, clickLevel: p.clickLevel ?? 0.55, metronome: !free, tracks: [],
  };
}

function newIdea() {
  engine.load(templateFromPrefs());
  const now = Date.now();
  ui.idea = { id: newId(), title: autoTitle(now), titled: false, notes: '', created: now, updated: now, saved: false };
  try { localStorage.setItem(CURRENT_KEY, ui.idea.id); } catch { /* ignore */ }
  setClearMode(false);
  renderAll();
}

async function openIdea(id) {
  await saveNow();
  const rec = await store.getIdea(id).catch(() => null);
  if (!rec) { newIdea(); return; }
  engine.load(rec.session);
  ui.idea = { ...rec.meta, saved: true };
  try { localStorage.setItem(CURRENT_KEY, id); } catch { /* ignore */ }
  setClearMode(false);
  renderAll();
}

async function restoreIdea() {
  let id = null;
  try { id = localStorage.getItem(CURRENT_KEY); } catch { /* ignore */ }
  if (id) {
    const rec = await store.getIdea(id).catch(() => null);
    if (rec) {
      engine.load(rec.session);
      ui.idea = { ...rec.meta, saved: true };
      renderAll();
      return;
    }
  }
  newIdea();
}

async function saveNow() {
  clearTimeout(ui.saveTimer);
  const idea = ui.idea;
  if (!idea || !engine.ready) return;
  if (!idea.saved && !engine.hasContent && !(idea.notes || '').trim() && !idea.titled) return;
  const layers = engine.tracks.filter((t) => t.data);
  const meta = {
    id: idea.id, title: idea.title, titled: idea.titled, notes: idea.notes || '',
    created: idea.created, updated: Date.now(),
    layers: layers.length, colors: layers.map((t) => t.color),
    free: engine.free, bpm: engine.bpm, bars: engine.bars, beatsPerBar: engine.beatsPerBar,
    seconds: engine.hasContent ? engine.loopDur : 0,
  };
  try {
    await store.saveIdea(meta, engine.snapshot());
    idea.saved = true;
    idea.updated = meta.updated;
  } catch (err) {
    console.error(err);
    toast('Couldn’t save. Your phone may be low on storage.');
  }
}
function scheduleSave() {
  clearTimeout(ui.saveTimer);
  ui.saveTimer = setTimeout(saveNow, 700);
}

// ---------------------------------------------------------------- engine events
engine.addEventListener('change', (e) => {
  renderAll();
  updateWakeLock();
  if (e.detail && e.detail.edited) scheduleSave();
});
engine.addEventListener('state', () => {
  if (!engine.ready || document.hidden) return;
  const st = engine.ctx.state;
  if (st === 'running') { if (!$('#resumeStep').hidden) hideOverlay(); }
  else showResume();
});
engine.addEventListener('problem', (e) => toast(e.detail.message, 5000));

let wakeLock = null;
async function updateWakeLock() {
  try {
    if (engine.playing && !wakeLock && navigator.wakeLock) {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    } else if (!engine.playing && wakeLock) {
      const w = wakeLock;
      wakeLock = null;
      await w.release();
    }
  } catch { /* not allowed right now */ }
}

document.addEventListener('visibilitychange', () => {
  if (!engine.ready) return;
  if (document.hidden) {
    if (engine.take && !engine.take.released) engine.cancelTake();
    engine.stop();
    saveNow();
  } else if (engine.ctx.state !== 'running') showResume();
});
window.addEventListener('pagehide', () => { saveNow(); });

// ---------------------------------------------------------------- start / resume
function showStep(name) {
  $('#start').hidden = false;
  $('#app').setAttribute('aria-hidden', 'true');
  $('#startStep').hidden = name !== 'start';
  $('#syncStep').hidden = name !== 'sync';
  $('#resumeStep').hidden = name !== 'resume';
}
function hideOverlay() {
  $('#start').hidden = true;
  $('#app').removeAttribute('aria-hidden');
  ui.dirty = true;
}
function showResume() { showStep('resume'); }

function micError(err) {
  if (err && (err.name === 'NotAllowedError' || err.name === 'SecurityError')) {
    return 'Microphone access is off. On iPhone: tap “aA” in the address bar → Website Settings → Microphone → Allow (or Settings → Apps → Safari → Microphone), then tap Start again.';
  }
  if (err && err.name === 'NotFoundError') return 'No microphone was found.';
  return `Couldn’t start audio: ${err && err.message ? err.message : err}`;
}

$('#startBtn').addEventListener('click', async () => {
  const btn = $('#startBtn');
  $('#startError').textContent = '';
  btn.disabled = true;
  btn.textContent = 'Starting…';
  try {
    engine.unlock();
    await engine.init();
  } catch (err) {
    console.error(err);
    try { engine.ctx && engine.ctx.close(); } catch { /* ignore */ }
    engine.ready = false;
    btn.disabled = false;
    btn.textContent = 'Try again';
    $('#startError').textContent = micError(err);
    return;
  }
  const p = readPrefs();
  if (p.inputBoost) engine.inputBoost = p.inputBoost;
  if (p.autoAlign === false) engine.autoAlign = false;
  await restoreIdea();
  store.askToPersist();
  if (!isSynced() && loopbackMs == null) showStep('sync');
  else hideOverlay();
  ui.dirty = true;
});
$('#syncBtn').addEventListener('click', async () => {
  const ok = await runSync($('#syncBtn'), $('#syncResult'), 'clap');
  if (ok) setTimeout(hideOverlay, 1800);
});
$('#speakerSyncBtn').addEventListener('click', async () => {
  const ok = await runSync($('#speakerSyncBtn'), $('#syncResult'), 'speaker');
  if (ok) setTimeout(hideOverlay, 1800);
});
$('#syncChip').addEventListener('click', () => { $('#syncResult').textContent = ''; showStep('sync'); });
$('#skipSyncBtn').addEventListener('click', () => {
  hideOverlay();
  toast('You can run the sync check any time in Setup');
});
$('#resumeBtn').addEventListener('click', async () => {
  try { await engine.ctx.resume(); } catch { /* ignore */ }
  hideOverlay();
});

if ('serviceWorker' in navigator && loopbackMs == null && (location.protocol === 'https:' || location.hostname === 'localhost')) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}

requestAnimationFrame(frame);
