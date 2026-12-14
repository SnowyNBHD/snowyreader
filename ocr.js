// On-device OCR with Tesseract.js, loaded only when first needed.
const TESSERACT_URL = 'https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js';
const MAX_SIDE = 2000;

let workerPromise = null;
let progressCb = null;

function loadScript(src) {
  return new Promise((resolve, reject) => {
    if (window.Tesseract) return resolve();
    const s = document.createElement('script');
    s.src = src;
    s.async = true;
    s.onload = () => resolve();
    s.onerror = () => reject(new Error('Could not download the OCR engine. Check your connection.'));
    document.head.appendChild(s);
  });
}

function getWorker() {
  if (!workerPromise) {
    workerPromise = (async () => {
      await loadScript(TESSERACT_URL);
      return window.Tesseract.createWorker('eng', 1, {
        logger: (m) => progressCb && progressCb(m),
      });
    })();
    workerPromise.catch(() => { workerPromise = null; });
  }
  return workerPromise;
}

// Big phone photos make OCR slow; shrink to a sensible size first.
async function prepareImage(file) {
  if (typeof HTMLCanvasElement !== 'undefined' && file instanceof HTMLCanvasElement) return file;
  try {
    const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
    const scale = Math.min(1, MAX_SIDE / Math.max(bmp.width, bmp.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bmp.width * scale);
    canvas.height = Math.round(bmp.height * scale);
    canvas.getContext('2d').drawImage(bmp, 0, 0, canvas.width, canvas.height);
    bmp.close && bmp.close();
    return canvas;
  } catch {
    return file;
  }
}

export function cleanOcrText(text) {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/(\p{L})-\n(\p{L})/gu, '$1$2')   // re-join words hyphenated across lines
    .replace(/[ \t]+\n/g, '\n')
    .replace(/([^\n])\n(?!\n)/g, '$1 ')       // single line breaks -> spaces
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

export async function recognize(file, onProgress) {
  progressCb = onProgress;
  onProgress && onProgress({ status: 'preparing image', progress: 0 });
  const image = await prepareImage(file);
  const worker = await getWorker();
  const { data } = await worker.recognize(image);
  progressCb = null;
  return cleanOcrText(data.text || '');
}
