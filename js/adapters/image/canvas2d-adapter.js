// SPDX-License-Identifier: AGPL-3.0
/**
 * Canvas2DAdapter (CPO-045 / CPO-071 ImageProcessorPort implementation)
 *
 * Uses browser Canvas2D for non-destructive crop & rotate, and delegates
 * colour-mode filters (`auto`, `grayscale`, `bw`) to the lazy Web Worker
 * (`js/lib/copio-filter-worker.js`) via `applyFilterLazy`.
 */
import { ImageProcessorPort } from './image-processor-port.js';
import { renderGeometryToCanvas, applyFilterLazy } from '../../utils/utils.js';

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = src;
  });
}

export class Canvas2DAdapter extends ImageProcessorPort {
  /**
   * Applies non-destructive edits (crop, quad, rotate, filter) to an original image source.
   * @param {string} originalSrc
   * @param {Object} edits
   * @returns {Promise<string>}
   */
  async renderEdits(originalSrc, edits = {}) {
    if (!originalSrc) return '';
    if (typeof document === 'undefined') {
      return originalSrc;
    }
    try {
      const img = await loadImage(originalSrc);
      const normalizedEdits = { ...edits };
      if (edits?.crop && 'w' in edits.crop) {
        normalizedEdits.crop = {
          x: Math.round((edits.crop.x || 0) * img.naturalWidth),
          y: Math.round((edits.crop.y || 0) * img.naturalHeight),
          width: Math.round((edits.crop.w || 1) * img.naturalWidth),
          height: Math.round((edits.crop.h || 1) * img.naturalHeight),
        };
      }
      if (edits?.rotate !== undefined) {
        normalizedEdits.rotation = edits.rotate;
      }

      const rawFilter = typeof normalizedEdits.filter === 'string' ? normalizedEdits.filter.toLowerCase() : 'none';
      const activeFilter = (rawFilter === 'auto' || rawFilter === 'grayscale' || rawFilter === 'bw') ? rawFilter : 'none';

      const canvas = renderGeometryToCanvas(img, normalizedEdits);
      if (activeFilter !== 'none') {
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
        await applyFilterLazy(imgData, activeFilter);
        ctx.putImageData(imgData, 0, 0);
      }
      return canvas.toDataURL('image/jpeg', 0.92);
    } catch {
      return originalSrc;
    }
  }

  /**
   * Crops an image source using normalized coordinates.
   * @param {string} src
   * @param {{ x: number, y: number, w: number, h: number }} crop
   * @returns {Promise<string>}
   */
  async crop(src, crop) {
    return this.renderEdits(src, { crop });
  }

  /**
   * Rotates an image source.
   * @param {string} src
   * @param {number} degrees
   * @returns {Promise<string>}
   */
  async rotate(src, degrees) {
    return this.renderEdits(src, { rotate: degrees });
  }

  /**
   * Applies a colour-mode filter (`none`, `original`, `auto`, `grayscale`, `bw`) to an image source.
   * @param {string} src
   * @param {'none'|'original'|'auto'|'grayscale'|'bw'} filter
   * @returns {Promise<string>}
   */
  async applyFilter(src, filter) {
    return this.renderEdits(src, { filter });
  }
}
