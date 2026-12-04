// SPDX-License-Identifier: AGPL-3.0
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyAutoEnhanceToImageData,
  applyGrayscaleToImageData,
  applySauvolaFilterToImageData,
  applyFilterToImageData,
} from '../js/lib/copio-filter-worker.js';
import { normalizeEditStack, hasActiveEdits } from '../sdk/models.js';

/**
 * Helper to create a synthetic RGBA document image buffer.
 */
function makeSyntheticDoc(width, height, pixelFn) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b] = pixelFn(x, y);
      const idx = (y * width + x) * 4;
      data[idx] = r;
      data[idx + 1] = g;
      data[idx + 2] = b;
      data[idx + 3] = 255;
    }
  }
  return { data, width, height };
}

function lumaAt(data, idx) {
  return (data[idx] * 77 + data[idx + 1] * 150 + data[idx + 2] * 29) >> 8;
}

test('normalizeEditStack supports original/none, auto, grayscale, and bw', () => {
  assert.equal(normalizeEditStack({ filter: 'original' }).filter, 'none');
  assert.equal(normalizeEditStack({ filter: 'none' }).filter, 'none');
  assert.equal(normalizeEditStack({ filter: 'auto' }).filter, 'auto');
  assert.equal(normalizeEditStack({ filter: 'grayscale' }).filter, 'grayscale');
  assert.equal(normalizeEditStack({ filter: 'bw' }).filter, 'bw');
  assert.equal(normalizeEditStack({ filter: 'AUTO' }).filter, 'auto');
  assert.equal(normalizeEditStack({ filter: 'unknown' }).filter, 'none');

  assert.equal(hasActiveEdits({ filter: 'original' }), false);
  assert.equal(hasActiveEdits({ filter: 'none' }), false);
  assert.equal(hasActiveEdits({ filter: 'auto' }), true);
  assert.equal(hasActiveEdits({ filter: 'grayscale' }), true);
  assert.equal(hasActiveEdits({ filter: 'bw' }), true);
});

test('applyGrayscaleToImageData converts colour pixels to neutral luminance', () => {
  const img = makeSyntheticDoc(16, 16, () => [200, 100, 50]);
  applyGrayscaleToImageData(img);
  for (let i = 0; i < img.data.length; i += 4) {
    assert.equal(img.data[i], img.data[i + 1]);
    assert.equal(img.data[i + 1], img.data[i + 2]);
    assert.equal(img.data[i + 3], 255);
  }
});

test('applySauvolaFilterToImageData binarizes dark text on light paper to 0 and 255', () => {
  const img = makeSyntheticDoc(40, 40, (x, y) => {
    const isInk = x >= 15 && x <= 25 && y >= 15 && y <= 25;
    return isInk ? [25, 25, 25] : [220, 220, 220];
  });
  applySauvolaFilterToImageData(img);
  let blacks = 0;
  let whites = 0;
  for (let i = 0; i < img.data.length; i += 4) {
    assert.ok(img.data[i] === 0 || img.data[i] === 255);
    if (img.data[i] === 0) blacks++;
    else whites++;
  }
  assert.ok(blacks > 50, 'expected dark ink pixels');
  assert.ok(whites > 500, 'expected white paper pixels');
});

test('applyAutoEnhanceToImageData removes cast shadow on synthetic receipt while keeping ink dark', () => {
  // Left half in heavy shadow (paper ~105), right half brightly lit (paper ~225), dark text stripes
  const img = makeSyntheticDoc(120, 80, (x, y) => {
    const isText = y >= 34 && y <= 40 && x % 12 < 4;
    const shade = x < 60 ? 0.48 : 0.92;
    const base = isText ? 45 : 240;
    const v = Math.round(base * shade);
    return [v, v, v];
  });

  const leftPaperIdx = (10 * 120 + 10) * 4;
  const rightPaperIdx = (10 * 120 + 100) * 4;
  const beforeGap = Math.abs(lumaAt(img.data, rightPaperIdx) - lumaAt(img.data, leftPaperIdx));

  applyAutoEnhanceToImageData(img);

  const afterLeft = lumaAt(img.data, leftPaperIdx);
  const afterRight = lumaAt(img.data, rightPaperIdx);
  const afterGap = Math.abs(afterRight - afterLeft);

  assert.ok(afterLeft > 200, `Expected shadowed paper to brighten (>200), got ${afterLeft}`);
  assert.ok(afterGap < beforeGap * 0.4, `Expected shadow gap to drop sharply (${beforeGap} -> ${afterGap})`);
});

test('applyAutoEnhanceToImageData neutralizes yellow paper cast', () => {
  // Warm yellow paper (230, 210, 145) with dark text
  const img = makeSyntheticDoc(80, 80, (x, y) => {
    const isText = x >= 30 && x <= 50 && y >= 35 && y <= 45;
    return isText ? [55, 50, 40] : [230, 210, 145];
  });

  const paperIdx = (10 * 80 + 10) * 4;
  const beforeCast = Math.abs(img.data[paperIdx] - img.data[paperIdx + 2]);

  applyAutoEnhanceToImageData(img);

  const afterCast = Math.abs(img.data[paperIdx] - img.data[paperIdx + 2]);
  assert.ok(afterCast < beforeCast * 0.25, `Expected yellow cast to neutralize (${beforeCast} -> ${afterCast})`);
  assert.ok(img.data[paperIdx + 2] > 220, `Expected blue channel on paper to brighten (>220), got ${img.data[paperIdx + 2]}`);
});

test('applyAutoEnhanceToImageData lifts low-light scan and expands contrast', () => {
  // Dim low-light paper (~90) with dark ink (~25)
  const img = makeSyntheticDoc(80, 80, (x, y) => {
    const isText = x >= 25 && x <= 55 && y >= 36 && y <= 42;
    return isText ? [25, 25, 25] : [92, 90, 88];
  });

  const paperIdx = (10 * 80 + 10) * 4;
  const inkIdx = (39 * 80 + 40) * 4;
  const beforeContrast = lumaAt(img.data, paperIdx) - lumaAt(img.data, inkIdx);

  applyAutoEnhanceToImageData(img);

  const afterPaper = lumaAt(img.data, paperIdx);
  const afterInk = lumaAt(img.data, inkIdx);
  const afterContrast = afterPaper - afterInk;

  assert.ok(afterPaper > 215, `Expected low-light paper to lift (>215), got ${afterPaper}`);
  assert.ok(afterContrast > beforeContrast * 2, `Expected contrast to double (${beforeContrast} -> ${afterContrast})`);
});

test('applyFilterToImageData leaves original/none untouched', () => {
  const img = makeSyntheticDoc(8, 8, () => [123, 45, 67]);
  applyFilterToImageData(img, 'original');
  assert.equal(img.data[0], 123);
  assert.equal(img.data[1], 45);
  assert.equal(img.data[2], 67);
});
