// Runs the heavy, pure-JS part of the effects (hit detection, pitch tracking,
// synthesis) off the main thread so the screen never stutters while a track renders.
import { preRender } from './dsp-core.js';

self.onmessage = (e) => {
  const { id, raw, sr, fx, nudge } = e.data;
  try {
    const { pre, info } = preRender(raw, sr, fx, nudge);
    const out = pre === raw ? pre.slice() : pre;
    self.postMessage({ id, pre: out, info }, [out.buffer]);
  } catch (err) {
    self.postMessage({ id, error: String(err && err.message ? err.message : err) });
  }
};
