// RSVP ("Spritz-style") core: tokenizing, pivot letter, timing, playback engine.

const CLOSERS = `["'”’»)\\]]*`;
const SENTENCE_END = new RegExp(`[.!?…]${CLOSERS}$`);
const CLAUSE_END = new RegExp(`[,;:—–]${CLOSERS}$`);
const MAX_LEN = 13;
const CHUNK = 10;

function chunkWord(w) {
  if (w.length <= MAX_LEN) return [w];
  const n = Math.ceil(w.length / CHUNK);
  const size = Math.ceil(w.length / n);
  const out = [];
  for (let i = 0; i < w.length; i += size) out.push(w.slice(i, i + size));
  return out.map((p, i) => (i < out.length - 1 ? p + '-' : p));
}

// Split very long words: at internal hyphens first, then into even chunks.
export function splitLong(w) {
  if (w.length <= MAX_LEN) return [w];
  const byHyphen = w.split(/(?<=[^-]-)(?=[^-])/);
  return byHyphen.flatMap(chunkWord);
}

export function tokenize(text) {
  const tokens = [];
  const sentenceStarts = [0];
  const paras = String(text).replace(/\r\n?/g, '\n').split(/\n\s*\n/);
  for (const p of paras) {
    const words = p.split(/\s+/).filter(Boolean);
    words.forEach((w, i) => {
      const parts = splitLong(w);
      parts.forEach((part, j) => {
        let end = null;
        if (j === parts.length - 1) {
          if (i === words.length - 1) end = 'para';
          else if (SENTENCE_END.test(w)) end = 'sentence';
          else if (CLAUSE_END.test(w)) end = 'clause';
        }
        tokens.push({ w: part, end });
        if (end === 'para' || end === 'sentence') sentenceStarts.push(tokens.length);
      });
    });
  }
  while (sentenceStarts.length && sentenceStarts[sentenceStarts.length - 1] >= tokens.length) sentenceStarts.pop();
  if (!sentenceStarts.length) sentenceStarts.push(0);
  return { tokens, sentenceStarts };
}

// Optimal recognition point: index of the letter the eye should fixate on.
export function pivotIndex(word) {
  const chars = Array.from(word);
  let start = 0;
  while (start < chars.length && !/[\p{L}\p{N}]/u.test(chars[start])) start++;
  if (start === chars.length) return Math.floor((chars.length - 1) / 2);
  let end = chars.length - 1;
  while (end > start && !/[\p{L}\p{N}]/u.test(chars[end])) end--;
  const len = end - start + 1;
  const offset = len <= 1 ? 0 : len <= 5 ? 1 : len <= 9 ? 2 : len <= 13 ? 3 : 4;
  return start + offset;
}

export function splitAtPivot(word) {
  const chars = Array.from(word);
  const i = pivotIndex(word);
  return { pre: chars.slice(0, i).join(''), pivot: chars[i] || '', post: chars.slice(i + 1).join('') };
}

export function delayMultiplier(tok, opts) {
  let m = 1;
  if (opts.punctPause) {
    if (tok.end === 'para') m = 2.6;
    else if (tok.end === 'sentence') m = 2.2;
    else if (tok.end === 'clause') m = 1.5;
  }
  if (opts.longSlow) {
    const len = tok.w.length;
    if (len > 8) m += 0.3;
    if (len > 11) m += 0.2;
  }
  return m;
}

const RAMP_WORDS = 6;

export class Engine {
  constructor({ onWord, onState, onEnd } = {}) {
    this.onWord = onWord || (() => {});
    this.onState = onState || (() => {});
    this.onEnd = onEnd || (() => {});
    this.tokens = [];
    this.starts = [0];
    this.prefix = [0];
    this.pos = 0;
    this.wpm = 300;
    this.opts = { punctPause: true, longSlow: true, ramp: true };
    this.playing = false;
    this.timer = null;
    this.rampLeft = 0;
  }

  get length() { return this.tokens.length; }

  load(text, pos = 0) {
    this.pause();
    const { tokens, sentenceStarts } = tokenize(text);
    this.tokens = tokens;
    this.starts = sentenceStarts;
    this.recalc();
    this.pos = this.clamp(pos);
    this.emit();
  }

  recalc() {
    const p = new Array(this.tokens.length + 1);
    p[0] = 0;
    for (let i = 0; i < this.tokens.length; i++) p[i + 1] = p[i] + delayMultiplier(this.tokens[i], this.opts);
    this.prefix = p;
  }

  setWpm(wpm) { this.wpm = wpm; }
  setOpts(opts) { this.opts = { ...this.opts, ...opts }; this.recalc(); }

  clamp(i) { return Math.max(0, Math.min(this.tokens.length - 1, i | 0)); }

  emit() {
    const tok = this.tokens[this.pos];
    this.onWord(tok ? tok.w : '', this.pos);
  }

  play() {
    if (!this.tokens.length || this.playing) return;
    if (this.pos >= this.tokens.length - 1) this.pos = 0;
    this.playing = true;
    this.rampLeft = this.opts.ramp ? RAMP_WORDS : 0;
    this.onState(true);
    this.step();
  }

  step() {
    clearTimeout(this.timer);
    this.emit();
    let d = (60000 / this.wpm) * delayMultiplier(this.tokens[this.pos], this.opts);
    if (this.rampLeft > 0) { d *= 1 + this.rampLeft * 0.15; this.rampLeft--; }
    this.timer = setTimeout(() => {
      if (this.pos >= this.tokens.length - 1) {
        this.pause();
        this.onEnd();
        return;
      }
      this.pos++;
      this.step();
    }, d);
  }

  pause() {
    clearTimeout(this.timer);
    this.timer = null;
    if (this.playing) { this.playing = false; this.onState(false); }
  }

  toggle() { this.playing ? this.pause() : this.play(); }

  seek(i) {
    this.pos = this.clamp(i);
    if (this.playing) this.step(); else this.emit();
  }

  sentenceStartAt(i) {
    let lo = 0;
    for (const s of this.starts) { if (s <= i) lo = s; else break; }
    return lo;
  }

  prevSentence() {
    const cur = this.sentenceStartAt(this.pos);
    // If we're already at (or just past) the start, jump to the previous sentence.
    const target = this.pos - cur <= 1 ? this.sentenceStartAt(Math.max(0, cur - 1)) : cur;
    this.seek(target);
  }

  nextSentence() {
    const next = this.starts.find((s) => s > this.pos);
    if (next !== undefined) this.seek(next);
  }

  // Tokens of the sentence containing i (for showing context while paused).
  sentenceAround(i) {
    const start = this.sentenceStartAt(i);
    const next = this.starts.find((s) => s > i);
    const end = next === undefined ? this.tokens.length : next;
    return { start, words: this.tokens.slice(start, end).map((t) => t.w) };
  }

  remainingMs() {
    if (!this.tokens.length) return 0;
    return (this.prefix[this.tokens.length] - this.prefix[this.pos]) * (60000 / this.wpm);
  }
}
