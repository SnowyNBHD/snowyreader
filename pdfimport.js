// PDF text extraction with Mozilla PDF.js (lazy-loaded from jsDelivr).
// Text-based PDFs are read directly; scanned (image-only) PDFs fall back to OCR per page.
import { cleanOcrText, recognize } from './ocr.js';

const PDFJS = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/legacy/build';
let libPromise = null;

function loadPdfJs() {
  if (!libPromise) {
    libPromise = import(`${PDFJS}/pdf.min.mjs`).then((lib) => {
      lib.GlobalWorkerOptions.workerSrc = `${PDFJS}/pdf.worker.min.mjs`;
      return lib;
    });
    libPromise.catch(() => { libPromise = null; });
  }
  return libPromise;
}

// Turn one page's positioned text items into lines, with blank lines at big vertical gaps.
export function pageText(items) {
  let out = '';
  let lastY = null;
  let lastH = 0;
  let pendingEOL = false;
  for (const it of items) {
    if (!('str' in it)) continue;
    // Empty items are just end-of-line markers; their position is unreliable.
    if (!it.str.trim()) { if (it.hasEOL || it.str) pendingEOL = pendingEOL || it.hasEOL; continue; }
    const y = it.transform[5];
    const h = Math.abs(it.height || it.transform[3] || 0);
    const gap = lastY === null ? 0 : Math.abs(lastY - y);
    if (out && gap > 1) {
      out += gap > Math.max(lastH, h) * 1.8 ? '\n\n' : '\n';
    } else if (out && pendingEOL) {
      out += '\n';
    } else if (out && !/\s$/.test(out) && !/^\s/.test(it.str)) {
      out += ' ';
    }
    out += it.str;
    pendingEOL = !!it.hasEOL;
    lastY = y;
    if (h) lastH = h;
  }
  // Drop lines that are only page numbers.
  return out.split('\n').filter((l) => !/^\s*(page\s*)?\d{1,4}\s*$/i.test(l)).join('\n');
}

async function renderPage(page) {
  const base = page.getViewport({ scale: 1 });
  const scale = Math.min(2.5, 2000 / Math.max(base.width, base.height));
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(viewport.width);
  canvas.height = Math.round(viewport.height);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvasContext: ctx, viewport }).promise;
  return canvas;
}

/**
 * Extract text from a PDF File.
 * onProgress({ msg, progress }) — progress is 0..1 or null for indeterminate.
 * Returns { text, pages, ocr } where ocr says whether OCR was needed.
 */
export async function extractPdf(file, onProgress = () => {}) {
  onProgress({ msg: 'Loading PDF reader…', progress: null });
  const lib = await loadPdfJs();
  const data = new Uint8Array(await file.arrayBuffer());
  let pdf;
  try {
    pdf = await lib.getDocument({ data, isEvalSupported: false }).promise;
  } catch (err) {
    if (err && err.name === 'PasswordException') throw new Error('That PDF is password-protected.');
    throw new Error('Could not open that PDF.');
  }

  const n = pdf.numPages;
  const pages = [];
  for (let i = 1; i <= n; i++) {
    onProgress({ msg: `Reading page ${i} of ${n}…`, progress: (i - 1) / n });
    const page = await pdf.getPage(i);
    const content = await page.getTextContent();
    pages.push(pageText(content.items));
    page.cleanup();
  }

  let text = cleanOcrText(pages.join('\n'));
  let ocr = false;

  // Little or no text layer: it's probably a scan, so OCR each page.
  if (text.replace(/\s/g, '').length < 20 * n) {
    ocr = true;
    const parts = [];
    for (let i = 1; i <= n; i++) {
      const page = await pdf.getPage(i);
      onProgress({ msg: `Scanned PDF: OCR page ${i} of ${n}…`, progress: (i - 1) / n });
      const canvas = await renderPage(page);
      page.cleanup();
      const pageTextOcr = await recognize(canvas, (m) => {
        if (m.status === 'recognizing text') {
          onProgress({ msg: `Scanned PDF: OCR page ${i} of ${n}…`, progress: (i - 1 + m.progress) / n });
        }
      });
      parts.push(pageTextOcr);
    }
    text = cleanOcrText(parts.join('\n\n'));
  }

  await pdf.destroy();
  onProgress({ msg: 'Done', progress: 1 });
  return { text, pages: n, ocr };
}
