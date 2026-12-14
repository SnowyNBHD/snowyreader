import { docs, kv, requestPersistence } from './db.js';
import { Engine, splitAtPivot, tokenize } from './rsvp.js';

const $ = (id) => document.getElementById(id);

const DEFAULTS = {
  wpm: 300,
  fontScale: 1,
  punctPause: true,
  longSlow: true,
  ramp: true,
  showContext: true,
};
let settings = { ...DEFAULTS };
let currentDoc = null;   // doc open in the reader
let editingId = null;    // doc being edited, or null for a new draft

/* ---------------- helpers ---------------- */
const views = { library: $('view-library'), editor: $('view-editor'), reader: $('view-reader') };
const visible = (name) => !views[name].hidden;
function show(name) {
  for (const [k, el] of Object.entries(views)) el.hidden = k !== name;
}

let toastTimer;
function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 2600);
}

function debounce(fn, ms) {
  let t;
  return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
}

function fmtTime(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

const countWords = (t) => (t.match(/\S+/g) || []).length;

function deriveTitle(text) {
  const first = text.trim().split(/\s+/).slice(0, 7).join(' ');
  if (!first) return 'Untitled';
  return first.length > 42 ? first.slice(0, 42).trim() + '…' : first;
}

const uid = () =>
  (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));

// A button that needs a second tap within 3s to confirm (no blocking dialogs).
function armable(btn, label, armedLabel, onConfirm) {
  let timer;
  btn.textContent = label;
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (btn.classList.contains('armed')) {
      clearTimeout(timer);
      btn.classList.remove('armed');
      btn.textContent = label;
      onConfirm();
    } else {
      btn.classList.add('armed');
      btn.textContent = armedLabel;
      timer = setTimeout(() => { btn.classList.remove('armed'); btn.textContent = label; }, 3000);
    }
  });
}

/* ---------------- settings ---------------- */
const saveSettings = debounce(() => kv.set('settings', settings), 300);

function applySettings() {
  document.documentElement.style.setProperty('--word-scale', settings.fontScale);
  $('wpm').value = settings.wpm;
  $('wpm-out').textContent = `${settings.wpm} wpm`;
  $('font-scale').value = settings.fontScale;
  $('opt-punct').checked = settings.punctPause;
  $('opt-long').checked = settings.longSlow;
  $('opt-ramp').checked = settings.ramp;
  $('opt-context').checked = settings.showContext;
  engine.setWpm(settings.wpm);
  engine.setOpts({ punctPause: settings.punctPause, longSlow: settings.longSlow, ramp: settings.ramp });
}

/* ---------------- navigation ---------------- */
function navigate(name) {
  if (visible('library') && name !== 'library') history.pushState({ v: name }, '');
  else if (name !== 'library') history.replaceState({ v: name }, '');
  show(name);
}

function backToLibrary() {
  if (history.state && history.state.v) history.back(); // popstate handles the rest
  else goLibrary();
}

async function goLibrary() {
  engine.pause();
  await savePosition();
  $('sheet').hidden = true;
  await renderLibrary();
  show('library');
}

window.addEventListener('popstate', () => { if (!visible('library')) goLibrary(); });

/* ---------------- library ---------------- */
async function renderLibrary() {
  const list = (await docs.all()).sort((a, b) => b.updated - a.updated);
  const ul = $('doc-list');
  ul.textContent = '';
  $('empty').hidden = list.length > 0;

  for (const d of list) {
    const total = Math.max(1, d.tokenCount || 1);
    const pct = total > 1 ? Math.min(1, d.position / (total - 1)) : 0;
    const minsLeft = Math.ceil((total - d.position) / settings.wpm);

    const li = document.createElement('li');
    li.className = 'doc';

    const open = document.createElement('button');
    open.className = 'doc-open';
    const title = document.createElement('div');
    title.className = 'doc-title';
    title.textContent = d.title;
    const meta = document.createElement('div');
    meta.className = 'doc-meta';
    meta.textContent = pct >= 1
      ? `${d.wordCount.toLocaleString()} words · finished`
      : `${d.wordCount.toLocaleString()} words · ${Math.round(pct * 100)}% · ~${minsLeft} min left`;
    const bar = document.createElement('div');
    bar.className = 'doc-bar';
    const fill = document.createElement('i');
    fill.style.width = `${pct * 100}%`;
    bar.appendChild(fill);
    open.append(title, meta, bar);
    open.addEventListener('click', () => openReader(d));

    const del = document.createElement('button');
    del.className = 'doc-del';
    armable(del, 'Delete', 'Sure?', async () => {
      await docs.remove(d.id);
      if ((await kv.get('lastDoc')) === d.id) await kv.remove('lastDoc');
      renderLibrary();
    });

    li.append(open, del);
    ul.appendChild(li);
  }

  const lastId = await kv.get('lastDoc');
  const last = list.find((d) => d.id === lastId);
  const resume = $('resume');
  if (last && last.position < (last.tokenCount || 1) - 1) {
    resume.hidden = false;
    resume.querySelector('.resume-title').textContent = last.title;
    resume.onclick = () => openReader(last);
  } else {
    resume.hidden = true;
  }
}

$('btn-new').addEventListener('click', () => openEditor(null));

/* ---------------- editor ---------------- */
const titleInput = $('title-input');
const textInput = $('text-input');

function updateWordCount() {
  const n = countWords(textInput.value);
  $('word-count').textContent = `${n.toLocaleString()} word${n === 1 ? '' : 's'} · ~${Math.max(1, Math.ceil(n / settings.wpm))} min at ${settings.wpm} wpm`;
}

const saveDraft = debounce(() => {
  if (editingId === null) kv.set('draft', { title: titleInput.value, text: textInput.value });
}, 400);

async function openEditor(doc) {
  editingId = doc ? doc.id : null;
  $('editor-heading').textContent = doc ? 'Edit text' : 'New text';
  if (doc) {
    titleInput.value = doc.title;
    textInput.value = doc.text;
  } else {
    const draft = (await kv.get('draft')) || { title: '', text: '' };
    titleInput.value = draft.title;
    textInput.value = draft.text;
  }
  updateWordCount();
  navigate('editor');
}

titleInput.addEventListener('input', saveDraft);
textInput.addEventListener('input', () => { updateWordCount(); saveDraft(); });

function insertText(str) {
  const { selectionStart: s, selectionEnd: e, value } = textInput;
  const before = value.slice(0, s);
  const sep = before && !/\s$/.test(before) ? (str.includes('\n') ? '\n\n' : ' ') : '';
  textInput.value = before + sep + str + value.slice(e);
  const caret = (before + sep + str).length;
  textInput.setSelectionRange(caret, caret);
  updateWordCount();
  saveDraft();
}

$('btn-paste').addEventListener('click', async () => {
  try {
    const clip = await navigator.clipboard.readText();
    if (!clip) return toast('Clipboard is empty');
    insertText(clip);
  } catch {
    textInput.focus();
    toast('Long-press the text box and choose Paste');
  }
});

armable($('btn-clear'), 'Clear', 'Sure?', () => {
  textInput.value = '';
  titleInput.value = '';
  updateWordCount();
  saveDraft();
});

$('ocr-input').addEventListener('change', async (e) => {
  const file = e.target.files && e.target.files[0];
  e.target.value = '';
  if (!file) return;
  const status = $('ocr-status');
  const bar = $('ocr-progress');
  const msg = $('ocr-msg');
  status.hidden = false;
  bar.removeAttribute('value');
  msg.textContent = 'Loading OCR engine…';
  $('btn-save').disabled = true;
  try {
    const { recognize } = await import('./ocr.js');
    const text = await recognize(file, (m) => {
      if (m.status === 'recognizing text') {
        bar.value = m.progress;
        msg.textContent = `Reading text… ${Math.round(m.progress * 100)}%`;
      } else if (m.status) {
        msg.textContent = m.status.charAt(0).toUpperCase() + m.status.slice(1) + '…';
      }
    });
    if (!text) toast('No text found in that photo');
    else { insertText(text); toast(`Added ${countWords(text)} words`); }
  } catch (err) {
    toast(err && err.message ? err.message : 'OCR failed');
  } finally {
    status.hidden = true;
    $('btn-save').disabled = false;
  }
});

$('pdf-input').addEventListener('change', async (e) => {
  const file = e.target.files && e.target.files[0];
  e.target.value = '';
  if (!file) return;
  const status = $('ocr-status');
  const bar = $('ocr-progress');
  const msg = $('ocr-msg');
  status.hidden = false;
  bar.removeAttribute('value');
  msg.textContent = 'Loading PDF reader…';
  $('btn-save').disabled = true;
  try {
    const { extractPdf } = await import('./pdfimport.js');
    const { text, pages, ocr } = await extractPdf(file, ({ msg: m, progress }) => {
      msg.textContent = m;
      if (progress === null) bar.removeAttribute('value'); else bar.value = progress;
    });
    if (!text) {
      toast('No text found in that PDF');
    } else {
      if (!titleInput.value.trim()) {
        titleInput.value = file.name.replace(/\.pdf$/i, '').replace(/[_-]+/g, ' ').trim();
      }
      insertText(text);
      toast(`Added ${countWords(text).toLocaleString()} words from ${pages} page${pages === 1 ? '' : 's'}${ocr ? ' (OCR)' : ''}`);
    }
  } catch (err) {
    toast(err && err.message ? err.message : 'Could not read that PDF');
  } finally {
    status.hidden = true;
    $('btn-save').disabled = false;
  }
});

$('btn-save').addEventListener('click', async () => {
  const text = textInput.value.trim();
  if (!text) return toast('Add some text first');
  const now = Date.now();
  const tokenCount = tokenize(text).tokens.length;
  let doc;
  if (editingId) {
    const old = await docs.get(editingId);
    doc = {
      ...old,
      title: titleInput.value.trim() || deriveTitle(text),
      text,
      position: old && old.text === text ? old.position : Math.min(old ? old.position : 0, tokenCount - 1),
      tokenCount,
      wordCount: countWords(text),
      updated: now,
    };
  } else {
    doc = {
      id: uid(),
      title: titleInput.value.trim() || deriveTitle(text),
      text,
      position: 0,
      tokenCount,
      wordCount: countWords(text),
      created: now,
      updated: now,
    };
  }
  await docs.put(doc);
  if (!editingId) await kv.remove('draft');
  openReader(doc);
});

$('editor-back').addEventListener('click', backToLibrary);

/* ---------------- reader ---------------- */
const wPre = $('w-pre');
const wPivot = $('w-pivot');
const wPost = $('w-post');
const scrub = $('scrub');
const hint = $('hint');
const contextEl = $('context');
let wakeLock = null;
let lastSave = 0;

const engine = new Engine({
  onWord(word, pos) {
    const { pre, pivot, post } = splitAtPivot(word);
    wPre.textContent = pre;
    wPivot.textContent = pivot;
    wPost.textContent = post;
    scrub.value = pos;
    $('pos-label').textContent = `${(pos + 1).toLocaleString()} / ${engine.length.toLocaleString()}`;
    $('time-left').textContent = `${fmtTime(engine.remainingMs())} left`;
    if (!engine.playing) renderContext();
    if (engine.playing && Date.now() - lastSave > 3000) savePosition();
  },
  onState(playing) {
    const btn = $('btn-play');
    btn.innerHTML = playing ? '&#10074;&#10074;' : '&#9654;';
    btn.setAttribute('aria-label', playing ? 'Pause' : 'Play');
    hint.hidden = playing;
    hint.textContent = 'Tap to resume';
    if (playing) contextEl.textContent = '';
    else { renderContext(); savePosition(); }
    setWakeLock(playing);
  },
  onEnd() {
    hint.textContent = 'Finished · tap to restart';
    toast('Finished!');
    savePosition();
  },
});

function renderContext() {
  contextEl.textContent = '';
  if (!settings.showContext || !engine.length) return;
  const { start, words } = engine.sentenceAround(engine.pos);
  const idx = engine.pos - start;
  const from = Math.max(0, idx - 25);
  const to = Math.min(words.length, idx + 25);
  if (from > 0) contextEl.append('… ');
  for (let i = from; i < to; i++) {
    if (i === idx) {
      const m = document.createElement('mark');
      m.textContent = words[i];
      contextEl.append(m);
    } else {
      contextEl.append(words[i]);
    }
    if (i < to - 1) contextEl.append(' ');
  }
  if (to < words.length) contextEl.append(' …');
}

async function setWakeLock(on) {
  try {
    if (on && 'wakeLock' in navigator && !wakeLock) {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    } else if (!on && wakeLock) {
      await wakeLock.release();
      wakeLock = null;
    }
  } catch { /* not supported or denied — fine */ }
}

async function savePosition() {
  if (!currentDoc || !engine.length) return;
  lastSave = Date.now();
  currentDoc.position = engine.pos;
  currentDoc.tokenCount = engine.length;
  currentDoc.updated = Date.now();
  try { await docs.put(currentDoc); } catch { /* ignore */ }
}

function openReader(doc) {
  currentDoc = doc;
  kv.set('lastDoc', doc.id);
  $('reader-title').textContent = doc.title;
  engine.load(doc.text, doc.position || 0);
  scrub.max = Math.max(0, engine.length - 1);
  scrub.value = engine.pos;
  const atEnd = engine.pos >= engine.length - 1 && engine.length > 1;
  hint.hidden = false;
  hint.textContent = atEnd ? 'Finished · tap to restart' : engine.pos > 0 ? 'Tap to resume' : 'Tap to start';
  $('btn-play').innerHTML = '&#9654;';
  navigate('reader');
}

$('stage').addEventListener('click', () => engine.toggle());
$('btn-play').addEventListener('click', () => engine.toggle());
$('btn-prev').addEventListener('click', () => engine.prevSentence());
$('btn-next').addEventListener('click', () => engine.nextSentence());
$('btn-back').addEventListener('click', () => engine.seek(engine.pos - 10));
$('btn-fwd').addEventListener('click', () => engine.seek(engine.pos + 10));
scrub.addEventListener('input', () => engine.seek(Number(scrub.value)));
scrub.addEventListener('change', savePosition);
$('reader-back').addEventListener('click', backToLibrary);

function setWpm(v) {
  settings.wpm = Math.max(100, Math.min(1000, Math.round(v / 25) * 25));
  engine.setWpm(settings.wpm);
  $('wpm').value = settings.wpm;
  $('wpm-out').textContent = `${settings.wpm} wpm`;
  $('time-left').textContent = `${fmtTime(engine.remainingMs())} left`;
  saveSettings();
}
$('wpm').addEventListener('input', (e) => setWpm(Number(e.target.value)));
$('wpm-down').addEventListener('click', () => setWpm(settings.wpm - 25));
$('wpm-up').addEventListener('click', () => setWpm(settings.wpm + 25));

/* settings sheet */
$('btn-settings').addEventListener('click', () => { engine.pause(); $('sheet').hidden = false; });
$('sheet-close').addEventListener('click', () => { $('sheet').hidden = true; });
$('sheet').addEventListener('click', (e) => { if (e.target.id === 'sheet') $('sheet').hidden = true; });
$('font-scale').addEventListener('input', (e) => {
  settings.fontScale = Number(e.target.value);
  document.documentElement.style.setProperty('--word-scale', settings.fontScale);
  saveSettings();
});
for (const [id, key] of [['opt-punct', 'punctPause'], ['opt-long', 'longSlow'], ['opt-ramp', 'ramp'], ['opt-context', 'showContext']]) {
  $(id).addEventListener('change', (e) => {
    settings[key] = e.target.checked;
    engine.setOpts({ punctPause: settings.punctPause, longSlow: settings.longSlow, ramp: settings.ramp });
    $('time-left').textContent = `${fmtTime(engine.remainingMs())} left`;
    renderContext();
    saveSettings();
  });
}
$('btn-edit').addEventListener('click', async () => {
  $('sheet').hidden = true;
  await savePosition();
  if (currentDoc) openEditor(currentDoc);
});

/* keyboard (desktop / bluetooth keyboards) */
document.addEventListener('keydown', (e) => {
  if (!visible('reader') || !$('sheet').hidden) return;
  if (e.target.matches('input[type="text"], textarea')) return;
  if (e.code === 'Space') { e.preventDefault(); engine.toggle(); }
  else if (e.key === 'ArrowLeft') engine.prevSentence();
  else if (e.key === 'ArrowRight') engine.nextSentence();
  else if (e.key === 'ArrowUp') { e.preventDefault(); setWpm(settings.wpm + 25); }
  else if (e.key === 'ArrowDown') { e.preventDefault(); setWpm(settings.wpm - 25); }
});

document.addEventListener('visibilitychange', () => {
  if (document.hidden) { engine.pause(); savePosition(); }
});

/* ---------------- boot ---------------- */
(async function init() {
  try {
    const saved = await kv.get('settings');
    if (saved) settings = { ...DEFAULTS, ...saved };
  } catch { /* first run */ }
  applySettings();
  history.replaceState(null, '');
  await renderLibrary();
  show('library');
  requestPersistence();
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }
})();
