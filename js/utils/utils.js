// SPDX-License-Identifier: AGPL-3.0
import exifr from '../lib/exifr.js';
import { normalizeQuad } from '../../sdk/models.js';
import { warpPerspectiveToCanvas } from './perspective.js';
import { getAssetBase, resolveAssetUrl } from './module-loader.js';

export async function extractExif(file) {
  try {
    return await exifr.parse(file) || null;
  } catch {
    return null;
  }
}

export function randomId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) =>
    b.toString(16).padStart(2, '0'),
  ).join('');
}

export async function fileToBase64(file) {
  if (typeof createImageBitmap === 'undefined' || typeof document === 'undefined') {
    if (file && typeof file.arrayBuffer === 'function') {
      const buf = await file.arrayBuffer();
      const bufCtor = /** @type {any} */ (globalThis).Buffer;
      const b64 = typeof bufCtor !== 'undefined'
        ? bufCtor.from(buf).toString('base64')
        : btoa(String.fromCharCode(...new Uint8Array(buf)));
      const mime = file.type || 'image/png';
      return `data:${mime};base64,${b64}`;
    }
    if (typeof file === 'string') return file;
  }

  const bitmap = await createImageBitmap(file);
  const MAX_W = 1654;
  const MAX_H = 2339;
  const scale = Math.min(1, MAX_W / bitmap.width, MAX_H / bitmap.height);

  // If image already fits max dimensions and is a standard web image, preserve original file bytes
  if (scale === 1 && (file.type === 'image/jpeg' || file.type === 'image/jpg' || file.type === 'image/png' || file.type === 'image/webp')) {
    bitmap.close();
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
  }

  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  const format = file.type === 'image/png' ? 'image/png' : 'image/jpeg';
  return canvas.toDataURL(format, format === 'image/png' ? undefined : 0.82);
}

/**
 * Local adaptive document binarization using the Sauvola algorithm (from Doxa framework)
 * Optimized using 2D Integral Images for O(W * H) linear time execution.
 * 
 * @param {ImageData} imageData 
 * @param {number} [windowSize=21] 
 * @param {number} [k=0.2] 
 * @param {number} [R=128] 
 * @returns {ImageData}
 */
export function applySauvolaToImageData(imageData, windowSize = 21, k = 0.2, R = 128) {
  const { data, width, height } = imageData;

  const stride = width + 1;
  const sum = new Float64Array((width + 1) * (height + 1));
  const sqSum = new Float64Array((width + 1) * (height + 1));
  const gray = new Uint8Array(width * height);

  // Build integral image & integral squared image
  for (let y = 0; y < height; y++) {
    let rowSum = 0;
    let rowSqSum = 0;
    const rowIdx = y * width;
    const sumRowIdx = (y + 1) * stride;
    const prevSumRowIdx = y * stride;

    for (let x = 0; x < width; x++) {
      const idx = (rowIdx + x) * 4;
      const g = (data[idx] * 77 + data[idx + 1] * 150 + data[idx + 2] * 29) >> 8;
      gray[rowIdx + x] = g;

      rowSum += g;
      rowSqSum += g * g;

      sum[sumRowIdx + x + 1] = sum[prevSumRowIdx + x + 1] + rowSum;
      sqSum[sumRowIdx + x + 1] = sqSum[prevSumRowIdx + x + 1] + rowSqSum;
    }
  }

  // Sauvola local window adaptive thresholding
  const half = Math.floor(windowSize / 2);

  for (let y = 0; y < height; y++) {
    const y1 = Math.max(0, y - half);
    const y2 = Math.min(height - 1, y + half);
    const y1Str = y1 * stride;
    const y2Str = (y2 + 1) * stride;

    for (let x = 0; x < width; x++) {
      const x1 = Math.max(0, x - half);
      const x2 = Math.min(width - 1, x + half);

      const count = (x2 - x1 + 1) * (y2 - y1 + 1);

      const areaSum = sum[y2Str + x2 + 1] - sum[y1Str + x2 + 1] - sum[y2Str + x1] + sum[y1Str + x1];
      const areaSqSum = sqSum[y2Str + x2 + 1] - sqSum[y1Str + x2 + 1] - sqSum[y2Str + x1] + sqSum[y1Str + x1];

      const mean = areaSum / count;
      const variance = Math.max(0, (areaSqSum / count) - (mean * mean));
      const stdDev = Math.sqrt(variance);

      const threshold = mean * (1 + k * ((stdDev / R) - 1));

      const pIdx = y * width + x;
      const pixelVal = gray[pIdx] < threshold ? 0 : 255;

      const dataIdx = pIdx * 4;
      data[dataIdx] = pixelVal;
      data[dataIdx + 1] = pixelVal;
      data[dataIdx + 2] = pixelVal;
    }
  }

  return imageData;
}

export function thresholdSrc(src, windowSize = 21, k = 0.2, R = 128) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const canvas = document.createElement('canvas');
      canvas.width = img.width;
      canvas.height = img.height;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0);

      const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
      applySauvolaToImageData(imageData, windowSize, k, R);
      ctx.putImageData(imageData, 0, 0);

      const isPng = src.startsWith('data:image/png');
      const format = isPng ? 'image/png' : 'image/jpeg';
      resolve(canvas.toDataURL(format, isPng ? undefined : 0.82));
    };
    img.src = src;
  });
}

export function rotateSrc(src) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const canvas = document.createElement('canvas');
      canvas.width = img.height;
      canvas.height = img.width;
      const ctx = canvas.getContext('2d');
      ctx.translate(canvas.width / 2, canvas.height / 2);
      ctx.rotate(Math.PI / 2);
      ctx.drawImage(img, -img.width / 2, -img.height / 2);
      const isPng = src.startsWith('data:image/png');
      const format = isPng ? 'image/png' : 'image/jpeg';
      resolve(canvas.toDataURL(format, isPng ? undefined : 0.82));
    };
    img.src = src;
  });
}

export function getCroppedSrc(cropper, originalSrc = '') {
  if (!cropper) return '';
  const canvas = cropper.getCroppedCanvas();
  const isPng = originalSrc.startsWith('data:image/png');
  const format = isPng ? 'image/png' : 'image/jpeg';
  return canvas.toDataURL(format, isPng ? undefined : 0.82);
}

/**
 * Normalizes an edit stack object.
 * @param {Object} [edits]
 * @returns {{ crop: { x: number, y: number, width?: number, height?: number, w?: number, h?: number } | null, quad: { topLeft: { x: number, y: number }, topRight: { x: number, y: number }, bottomRight: { x: number, y: number }, bottomLeft: { x: number, y: number } } | null, rotation: number, filter: string }}
 */
export function normalizeEdits(edits) {
  if (!edits || typeof edits !== 'object') {
    return { crop: null, quad: null, rotation: 0, filter: 'none' };
  }
  let crop = null;
  if (edits.crop && typeof edits.crop === 'object') {
    if (edits.crop.width > 0 && edits.crop.height > 0) {
      crop = {
        x: Math.round(edits.crop.x || 0),
        y: Math.round(edits.crop.y || 0),
        width: Math.round(edits.crop.width),
        height: Math.round(edits.crop.height),
      };
    } else if (edits.crop.w > 0 && edits.crop.h > 0) {
      crop = {
        x: Number(edits.crop.x) || 0,
        y: Number(edits.crop.y) || 0,
        w: Number(edits.crop.w) || 1,
        h: Number(edits.crop.h) || 1,
      };
    }
  }
  const quad = normalizeQuad(edits.quad);
  const rawRot = edits.rotation !== undefined ? edits.rotation : edits.rotate;
  const rotation = ((Math.round(Number(rawRot) || 0) % 360) + 360) % 360;
  const rawFilter = typeof edits.filter === 'string' ? edits.filter.trim().toLowerCase() : 'none';
  const filter = (rawFilter === 'auto' || rawFilter === 'grayscale' || rawFilter === 'bw') ? rawFilter : 'none';
  return { crop, quad, rotation, filter };
}

/**
 * Checks whether an edit stack contains any active transformations.
 * @param {Object} [edits]
 * @returns {boolean}
 */
export function hasActiveEdits(edits) {
  if (!edits) return false;
  const n = normalizeEdits(edits);
  return !!(n.crop || n.quad || n.rotation !== 0 || n.filter !== 'none');
}

/**
 * Renders geometry-only edits (quad warp or rectangular crop + rotation) onto a new canvas.
 * Separated from filter application so `<copio-scanner>` can offload filters to the lazy
 * worker without bundling synchronous filter algorithms into the initial entry chunk (CPO-071).
 * @param {HTMLImageElement|HTMLCanvasElement} imgOrCanvas
 * @param {Object} [edits]
 * @returns {HTMLCanvasElement}
 */
export function renderGeometryToCanvas(imgOrCanvas, edits) {
  const norm = normalizeEdits(edits);
  const srcWidth = /** @type {any} */ (imgOrCanvas).naturalWidth || imgOrCanvas.width || 0;
  const srcHeight = /** @type {any} */ (imgOrCanvas).naturalHeight || imgOrCanvas.height || 0;

  // 1. Perspective Warp (quad) or Rectangular Crop
  let cropCanvas;
  if (norm.quad) {
    cropCanvas = warpPerspectiveToCanvas(imgOrCanvas, norm.quad);
  } else {
    cropCanvas = document.createElement('canvas');
    let cWidth = srcWidth;
    let cHeight = srcHeight;
    let cropX = 0;
    let cropY = 0;

    if (norm.crop) {
      const cropObj = /** @type {any} */ (norm.crop);
      if ('w' in cropObj && !('width' in cropObj)) {
        cropX = Math.max(0, Math.min(Math.round(cropObj.x * srcWidth), srcWidth));
        cropY = Math.max(0, Math.min(Math.round(cropObj.y * srcHeight), srcHeight));
        cWidth = Math.max(1, Math.min(Math.round(cropObj.w * srcWidth), srcWidth - cropX));
        cHeight = Math.max(1, Math.min(Math.round(cropObj.h * srcHeight), srcHeight - cropY));
      } else {
        cropX = Math.max(0, Math.min(cropObj.x, srcWidth));
        cropY = Math.max(0, Math.min(cropObj.y, srcHeight));
        cWidth = Math.max(1, Math.min(cropObj.width, srcWidth - cropX));
        cHeight = Math.max(1, Math.min(cropObj.height, srcHeight - cropY));
      }
    }

    cropCanvas.width = cWidth;
    cropCanvas.height = cHeight;
    const cropCtx = cropCanvas.getContext('2d');
    cropCtx.drawImage(imgOrCanvas, cropX, cropY, cWidth, cHeight, 0, 0, cWidth, cHeight);
  }

  // 2. Rotate
  let workingCanvas = cropCanvas;
  if (norm.rotation !== 0) {
    const rot = norm.rotation;
    const rotCanvas = document.createElement('canvas');
    if (rot === 90 || rot === 270) {
      rotCanvas.width = workingCanvas.height;
      rotCanvas.height = workingCanvas.width;
    } else {
      rotCanvas.width = workingCanvas.width;
      rotCanvas.height = workingCanvas.height;
    }
    const rCtx = rotCanvas.getContext('2d');
    rCtx.translate(rotCanvas.width / 2, rotCanvas.height / 2);
    rCtx.rotate((rot * Math.PI) / 180);
    rCtx.drawImage(workingCanvas, -workingCanvas.width / 2, -workingCanvas.height / 2);
    workingCanvas = rotCanvas;
  }

  return workingCanvas;
}

/**
 * Renders an image or canvas through the edit stack synchronously onto a new canvas.
 * @param {HTMLImageElement|HTMLCanvasElement} imgOrCanvas
 * @param {Object} [edits]
 * @returns {HTMLCanvasElement}
 */
export function renderEditsToCanvas(imgOrCanvas, edits) {
  const norm = normalizeEdits(edits);
  const workingCanvas = renderGeometryToCanvas(imgOrCanvas, norm);

  // 3. Filter
  if (norm.filter === 'bw' || norm.filter === 'grayscale') {
    const wCtx = workingCanvas.getContext('2d');
    const imgData = wCtx.getImageData(0, 0, workingCanvas.width, workingCanvas.height);
    if (norm.filter === 'bw') {
      applySauvolaToImageData(imgData);
    } else {
      const d = imgData.data;
      for (let i = 0; i < d.length; i += 4) {
        const g = (d[i] * 77 + d[i + 1] * 150 + d[i + 2] * 29) >> 8;
        d[i] = d[i + 1] = d[i + 2] = g;
      }
    }
    wCtx.putImageData(imgData, 0, 0);
  }

  return workingCanvas;
}

let _filterWorker = null;
let _filterWorkerUnavailable = false;
let _inlineFilterMod = null;
let _filterReqId = 1;
const _filterPending = new Map();

function getFilterWorkerUrl() {
  let url = resolveAssetUrl('js/lib/copio-filter-worker.js');
  if (
    getAssetBase() === '.' &&
    typeof location !== 'undefined' &&
    location.pathname.length > 1 &&
    !url.startsWith('/') &&
    !/^(https?:|blob:|data:)/i.test(url)
  ) {
    url = `/${url}`;
  }
  return url;
}

function getFilterWorker() {
  if (_filterWorkerUnavailable || typeof Worker === 'undefined') return null;
  if (_filterWorker) return _filterWorker;
  try {
    const w = new Worker(getFilterWorkerUrl(), { type: 'module' });
    w.onmessage = ({ data: d = {} }) => {
      const p = _filterPending.get(d.id);
      if (!p) return;
      _filterPending.delete(d.id);
      if (d.ok) p.resolve(new Uint8ClampedArray(d.buffer));
      else p.reject(new Error(d.error || 'Filter worker error'));
    };
    w.onerror = () => {
      _filterWorkerUnavailable = true;
      _filterWorker = null;
      _filterPending.forEach((p) => p.reject(new Error('Filter worker failed')));
      _filterPending.clear();
    };
    return (_filterWorker = w);
  } catch {
    _filterWorkerUnavailable = true;
    return null;
  }
}

/**
 * Runs a colour-mode filter (`auto`, `grayscale`, `bw`) asynchronously in the
 * lazy Web Worker (`js/lib/copio-filter-worker.js`), falling back to dynamic
 * import in environments without Workers.
 * @param {ImageData} imageData
 * @param {string} filter
 * @returns {Promise<ImageData>}
 */
export async function applyFilterLazy(imageData, filter) {
  if (!filter || filter === 'none' || filter === 'original') return imageData;
  const worker = getFilterWorker();
  if (worker) {
    try {
      const copy = new Uint8ClampedArray(imageData.data);
      const out = await new Promise((resolve, reject) => {
        const id = _filterReqId++;
        _filterPending.set(id, { resolve, reject });
        worker.postMessage(
          { id, filter, width: imageData.width, height: imageData.height, buffer: copy.buffer },
          [copy.buffer],
        );
      });
      imageData.data.set(out);
      return imageData;
    } catch {
      // Fall through to inline lazy import
    }
  }
  if (!_inlineFilterMod) {
    const fallbackRelative = ['..', 'lib', 'copio-filter-worker.js'].join('/');
    if (typeof location !== 'undefined') {
      try {
        _inlineFilterMod = await import(/* @vite-ignore */ getFilterWorkerUrl());
      } catch {
        _inlineFilterMod = await import(/* @vite-ignore */ fallbackRelative);
      }
    } else {
      const base = getAssetBase();
      const modPath = base && base !== '.' ? resolveAssetUrl('js/lib/copio-filter-worker.js') : fallbackRelative;
      _inlineFilterMod = await import(/* @vite-ignore */ modPath);
    }
  }
  _inlineFilterMod.applyFilterToImageData(imageData, filter);
  return imageData;
}

/**
 * Applies non-destructive edits to an original image src.
 * Resolves to the derived data URL.
 *
 * @param {string} originalSrc
 * @param {Object} [edits]
 * @returns {Promise<string>}
 */
export function applyEdits(originalSrc, edits) {
  if (!originalSrc) return Promise.resolve('');
  const norm = normalizeEdits(edits);
  if (!hasActiveEdits(norm)) {
    return Promise.resolve(originalSrc);
  }

  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = async () => {
      try {
        const isPng = originalSrc.startsWith('data:image/png');
        const format = isPng ? 'image/png' : 'image/jpeg';
        const canvas = renderGeometryToCanvas(img, norm);
        if (norm.filter !== 'none') {
          const ctx = canvas.getContext('2d', { willReadFrequently: true });
          const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
          await applyFilterLazy(imgData, norm.filter);
          ctx.putImageData(imgData, 0, 0);
        }
        resolve(canvas.toDataURL(format, isPng ? undefined : 0.82));
      } catch (err) {
        reject(err);
      }
    };
    img.onerror = reject;
    img.src = originalSrc;
  });
}


