// SPDX-License-Identifier: AGPL-3.0
/**
 * Copio Lazy Image Filter Worker & Module (CPO-071)
 *
 * Dual-mode ESM module:
 * - Runs inside a dedicated Web Worker (`new Worker(url, { type: 'module' })`)
 *   to keep the UI thread responsive during heavy pixel processing.
 * - Can also be dynamically imported in-process as a fallback in Node.js or
 *   environments where Web Workers are unavailable.
 *
 * Ships as a standalone lazy asset in `js/lib/copio-filter-worker.js`
 * (`dist/js/lib/copio-filter-worker.js`) so filter code adds 0 KB to the
 * initial `<copio-scanner>` bundle budget (CPO-068).
 */

/**
 * Clamp a numeric channel value to [0, 255].
 * @param {number} v
 * @returns {number}
 */
function clamp255(v) {
  return v <= 0 ? 0 : v >= 255 ? 255 : Math.round(v);
}

/**
 * Convert an RGBA ImageData-like object to perceptual grayscale in place.
 * Uses Rec. 601 luminance weights matching Sauvola preprocessing.
 *
 * @param {{ data: Uint8ClampedArray|Uint8Array, width: number, height: number }} imageData
 * @returns {{ data: Uint8ClampedArray|Uint8Array, width: number, height: number }}
 */
export function applyGrayscaleToImageData(imageData) {
  const { data } = imageData;
  for (let i = 0; i < data.length; i += 4) {
    const g = (data[i] * 77 + data[i + 1] * 150 + data[i + 2] * 29) >> 8;
    data[i] = g;
    data[i + 1] = g;
    data[i + 2] = g;
  }
  return imageData;
}

/**
 * Local adaptive document binarization using the Sauvola algorithm.
 * O(W * H) via 2D integral images.
 *
 * @param {{ data: Uint8ClampedArray|Uint8Array, width: number, height: number }} imageData
 * @param {number} [windowSize=21]
 * @param {number} [k=0.2]
 * @param {number} [R=128]
 * @returns {{ data: Uint8ClampedArray|Uint8Array, width: number, height: number }}
 */
export function applySauvolaFilterToImageData(imageData, windowSize = 21, k = 0.2, R = 128) {
  const { data, width, height } = imageData;
  const stride = width + 1;
  const sum = new Float64Array(stride * (height + 1));
  const sqSum = new Float64Array(stride * (height + 1));
  const gray = new Uint8Array(width * height);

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

/**
 * Estimate a smooth per-channel local paper illumination map on a coarse grid.
 * Uses the 88th percentile per cell so dark text never pulls down the local
 * background estimate (avoiding halos around bold text), then applies a
 * separable 3x3 box blur across the coarse grid.
 *
 * @param {Uint8ClampedArray|Uint8Array} data
 * @param {number} width
 * @param {number} height
 * @returns {{ gridW: number, gridH: number, bgR: Float32Array, bgG: Float32Array, bgB: Float32Array }}
 */
function estimateLocalBackground(data, width, height) {
  const targetCells = 28;
  const maxDim = Math.max(width, height);
  const cellSize = Math.max(8, Math.round(maxDim / targetCells));
  const gridW = Math.max(1, Math.ceil(width / cellSize));
  const gridH = Math.max(1, Math.ceil(height / cellSize));
  const totalCells = gridW * gridH;

  const bgR = new Float32Array(totalCells);
  const bgG = new Float32Array(totalCells);
  const bgB = new Float32Array(totalCells);

  // Reusable 256-bin histograms for fast percentile calculation per cell
  const histR = new Uint32Array(256);
  const histG = new Uint32Array(256);
  const histB = new Uint32Array(256);

  const percentileFromHist = (hist, count, pct) => {
    const target = Math.max(1, Math.floor(count * pct));
    let acc = 0;
    for (let i = 0; i < 256; i++) {
      acc += hist[i];
      if (acc >= target) return i;
    }
    return 255;
  };

  // Subsample stride inside very large cells to keep background estimation fast
  const step = Math.max(1, Math.floor(cellSize / 16));

  for (let gy = 0; gy < gridH; gy++) {
    const y0 = gy * cellSize;
    const y1 = Math.min(height, y0 + cellSize);
    for (let gx = 0; gx < gridW; gx++) {
      const x0 = gx * cellSize;
      const x1 = Math.min(width, x0 + cellSize);

      histR.fill(0);
      histG.fill(0);
      histB.fill(0);
      let count = 0;

      for (let y = y0; y < y1; y += step) {
        const rowOffset = y * width;
        for (let x = x0; x < x1; x += step) {
          const idx = (rowOffset + x) * 4;
          histR[data[idx]]++;
          histG[data[idx + 1]]++;
          histB[data[idx + 2]]++;
          count++;
        }
      }

      const cellIdx = gy * gridW + gx;
      if (count === 0) {
        bgR[cellIdx] = 255;
        bgG[cellIdx] = 255;
        bgB[cellIdx] = 255;
      } else {
        bgR[cellIdx] = Math.max(48, percentileFromHist(histR, count, 0.88));
        bgG[cellIdx] = Math.max(48, percentileFromHist(histG, count, 0.88));
        bgB[cellIdx] = Math.max(48, percentileFromHist(histB, count, 0.88));
      }
    }
  }

  // Smooth coarse background grid (2 passes of 3x3 weighted box filter) so transitions are seamless
  const smoothGrid = (src) => {
    let cur = src;
    let tmp = new Float32Array(totalCells);
    for (let pass = 0; pass < 2; pass++) {
      for (let gy = 0; gy < gridH; gy++) {
        for (let gx = 0; gx < gridW; gx++) {
          let acc = 0;
          let wSum = 0;
          for (let dy = -1; dy <= 1; dy++) {
            const ny = gy + dy;
            if (ny < 0 || ny >= gridH) continue;
            for (let dx = -1; dx <= 1; dx++) {
              const nx = gx + dx;
              if (nx < 0 || nx >= gridW) continue;
              const weight = (dx === 0 && dy === 0) ? 4 : (dx === 0 || dy === 0 ? 2 : 1);
              acc += cur[ny * gridW + nx] * weight;
              wSum += weight;
            }
          }
          tmp[gy * gridW + gx] = acc / wSum;
        }
      }
      const swap = cur;
      cur = tmp;
      tmp = swap;
    }
    return cur;
  };

  return {
    gridW,
    gridH,
    bgR: smoothGrid(bgR),
    bgG: smoothGrid(bgG),
    bgB: smoothGrid(bgB),
  };
}

/**
 * Bilinearly sample a coarse grid at normalized cell coordinates.
 * @param {Float32Array} grid
 * @param {number} gridW
 * @param {number} gridH
 * @param {number} fx
 * @param {number} fy
 * @returns {number}
 */
function sampleGridBilinear(grid, gridW, gridH, fx, fy) {
  const x0 = Math.max(0, Math.min(gridW - 1, Math.floor(fx)));
  const y0 = Math.max(0, Math.min(gridH - 1, Math.floor(fy)));
  const x1 = Math.min(gridW - 1, x0 + 1);
  const y1 = Math.min(gridH - 1, y0 + 1);
  const tx = Math.max(0, Math.min(1, fx - x0));
  const ty = Math.max(0, Math.min(1, fy - y0));

  const v00 = grid[y0 * gridW + x0];
  const v10 = grid[y0 * gridW + x1];
  const v01 = grid[y1 * gridW + x0];
  const v11 = grid[y1 * gridW + x1];

  const top = v00 + (v10 - v00) * tx;
  const bot = v01 + (v11 - v01) * tx;
  return top + (bot - top) * ty;
}

/**
 * Auto-enhance ("Magic") document filter:
 * 1. Smooth local illumination & white-balance normalization (removes cast
 *    shadows and yellow/warm paper tint without halos around text).
 * 2. Percentile contrast stretch with safe ink/paper clamping (improves faded
 *    receipts and low-light scans while preserving colour stamps/logos).
 *
 * @param {{ data: Uint8ClampedArray|Uint8Array, width: number, height: number }} imageData
 * @returns {{ data: Uint8ClampedArray|Uint8Array, width: number, height: number }}
 */
export function applyAutoEnhanceToImageData(imageData) {
  const { data, width, height } = imageData;
  if (width <= 0 || height <= 0 || data.length < width * height * 4) {
    return imageData;
  }

  // Pass 1: Local shadow removal + per-channel white balance
  const { gridW, gridH, bgR, bgG, bgB } = estimateLocalBackground(data, width, height);

  // Target clean paper white (248 avoids hard clipping subtle highlights while looking crisp)
  const targetWhite = 248;
  // Blend factor for illumination correction (0.88 removes shadows & colour cast naturally)
  const strength = 0.88;
  const lumaHist = new Uint32Array(256);

  const scaleX = gridW / width;
  const scaleY = gridH / height;

  for (let y = 0; y < height; y++) {
    const fy = (y + 0.5) * scaleY - 0.5;
    const rowOffset = y * width;
    for (let x = 0; x < width; x++) {
      const fx = (x + 0.5) * scaleX - 0.5;
      const idx = (rowOffset + x) * 4;

      const bR = sampleGridBilinear(bgR, gridW, gridH, fx, fy);
      const bG = sampleGridBilinear(bgG, gridW, gridH, fx, fy);
      const bB = sampleGridBilinear(bgB, gridW, gridH, fx, fy);

      const r = data[idx];
      const g = data[idx + 1];
      const b = data[idx + 2];

      // Divide pixel by local paper background, capped gain so dark regions don't amplify noise excessively
      const gainR = Math.min(3.2, targetWhite / bR);
      const gainG = Math.min(3.2, targetWhite / bG);
      const gainB = Math.min(3.2, targetWhite / bB);

      const nr = clamp255(r * (1 + (gainR - 1) * strength));
      const ng = clamp255(g * (1 + (gainG - 1) * strength));
      const nb = clamp255(b * (1 + (gainB - 1) * strength));

      data[idx] = nr;
      data[idx + 1] = ng;
      data[idx + 2] = nb;

      const luma = (nr * 77 + ng * 150 + nb * 29) >> 8;
      lumaHist[luma]++;
    }
  }

  // Pass 2: Percentile contrast stretch (black/white point normalization + crisp ink)
  const totalPixels = width * height;
  const lowTarget = Math.max(1, Math.floor(totalPixels * 0.015));
  const highTarget = Math.max(1, Math.floor(totalPixels * 0.94));

  let acc = 0;
  let pLow = 0;
  for (let i = 0; i < 256; i++) {
    acc += lumaHist[i];
    if (acc >= lowTarget) {
      pLow = i;
      break;
    }
  }

  acc = 0;
  let pHigh = 255;
  for (let i = 0; i < 256; i++) {
    acc += lumaHist[i];
    if (acc >= highTarget) {
      pHigh = i;
      break;
    }
  }

  // Guard rails: never crush mostly-white pages or over-darken bright images
  const blackPoint = Math.min(pLow, 72);
  const whitePoint = Math.max(pHigh, 195);
  const span = Math.max(48, whitePoint - blackPoint);

  // Build 256-entry LUT combining linear stretch + gentle ink-crispness gamma
  const lut = new Uint8ClampedArray(256);
  for (let i = 0; i < 256; i++) {
    const norm = Math.max(0, Math.min(1, (i - blackPoint) / span));
    // Gentle S-curve: deepens dark ink (<0.45) and lifts near-white paper (>0.82)
    let curved = norm;
    if (norm < 0.5) {
      curved = 0.5 * Math.pow(norm * 2, 1.12);
    } else {
      curved = 1 - 0.5 * Math.pow((1 - norm) * 2, 1.18);
    }
    lut[i] = clamp255(curved * 255);
  }

  for (let i = 0; i < data.length; i += 4) {
    data[i] = lut[data[i]];
    data[i + 1] = lut[data[i + 1]];
    data[i + 2] = lut[data[i + 2]];
  }

  return imageData;
}

/**
 * Dispatch a named Copio colour mode filter in place.
 *
 * @param {{ data: Uint8ClampedArray|Uint8Array, width: number, height: number }} imageData
 * @param {string} filter - 'none' | 'original' | 'auto' | 'grayscale' | 'bw'
 * @returns {{ data: Uint8ClampedArray|Uint8Array, width: number, height: number }}
 */
export function applyFilterToImageData(imageData, filter) {
  if (!filter || filter === 'none' || filter === 'original') {
    return imageData;
  }
  if (filter === 'auto') {
    return applyAutoEnhanceToImageData(imageData);
  }
  if (filter === 'grayscale') {
    return applyGrayscaleToImageData(imageData);
  }
  if (filter === 'bw') {
    return applySauvolaFilterToImageData(imageData);
  }
  return imageData;
}

// Web Worker message handler (active only when running inside a dedicated Worker)
if (
  typeof self !== 'undefined' &&
  typeof self.postMessage === 'function' &&
  typeof window === 'undefined' &&
  typeof document === 'undefined'
) {
  self.onmessage = (event) => {
    const msg = event.data;
    if (!msg || typeof msg !== 'object') return;
    const { id, filter, width, height, buffer } = msg;
    try {
      const data = new Uint8ClampedArray(buffer);
      applyFilterToImageData({ data, width, height }, filter);
      self.postMessage({ id, ok: true, buffer: data.buffer }, /** @type {any} */ ([data.buffer]));
    } catch (err) {
      self.postMessage({
        id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };
}
