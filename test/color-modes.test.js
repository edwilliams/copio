// SPDX-License-Identifier: AGPL-3.0
import { expect } from '@esm-bundle/chai';
import '../sdk/scanner.js';
import { Canvas2DAdapter } from '../js/adapters/image/canvas2d-adapter.js';
import { MemoryStorageAdapter } from '../js/adapters/storage/memory-adapter.js';
import { enableTestCommercialLicense } from './mocks/test-license.js';

async function loadImageMetrics(src) {
  const img = await new Promise((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = reject;
    el.src = src;
  });
  const canvas = document.createElement('canvas');
  canvas.width = img.naturalWidth || img.width;
  canvas.height = img.naturalHeight || img.height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(img, 0, 0);
  const { data, width, height } = ctx.getImageData(0, 0, canvas.width, canvas.height);

  // Sample central document region (20%..80%) to measure paper whiteness & colour cast
  const x0 = Math.floor(width * 0.2);
  const x1 = Math.floor(width * 0.8);
  const y0 = Math.floor(height * 0.2);
  const y1 = Math.floor(height * 0.8);

  const lumas = [];
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let count = 0;

  for (let y = y0; y < y1; y += 2) {
    for (let x = x0; x < x1; x += 2) {
      const idx = (y * width + x) * 4;
      const r = data[idx];
      const g = data[idx + 1];
      const b = data[idx + 2];
      lumas.push((r * 77 + g * 150 + b * 29) >> 8);
      sumR += r;
      sumG += g;
      sumB += b;
      count++;
    }
  }

  lumas.sort((a, b) => a - b);
  const p10 = lumas[Math.floor(lumas.length * 0.10)] || 0;
  const p50 = lumas[Math.floor(lumas.length * 0.50)] || 0;
  const p85 = lumas[Math.floor(lumas.length * 0.85)] || 0;
  const meanR = sumR / Math.max(1, count);
  const meanG = sumG / Math.max(1, count);
  const meanB = sumB / Math.max(1, count);

  return {
    width,
    height,
    p10,
    p50,
    p85,
    contrast: p85 - p10,
    meanR,
    meanG,
    meanB,
    yellowCast: Math.abs(meanR - meanB),
  };
}

async function createColorTestFile() {
  const canvas = document.createElement('canvas');
  canvas.width = 120;
  canvas.height = 160;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#e6d291'; // Warm yellow paper
  ctx.fillRect(0, 0, 120, 160);
  ctx.fillStyle = '#222222';
  ctx.fillRect(20, 40, 80, 12);
  ctx.fillRect(20, 70, 60, 12);
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
  return new File([blob], 'yellow-receipt.png', { type: 'image/png' });
}

describe('Auto-Enhance & Colour Modes (CPO-071)', () => {
  let container;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
  });

  afterEach(() => {
    container?.remove();
  });

  it('visibly improves shadowed receipt, yellow paper, and low-light fixtures from test/fixtures/scans/', async () => {
    const gtResp = await fetch('/test/fixtures/scans/ground-truth.json');
    expect(gtResp.ok).to.be.true;
    const gt = await gtResp.json();
    expect(gt.cpo071Fixtures).to.exist;

    const adapter = new Canvas2DAdapter();
    const cases = [
      { key: 'shadowed_receipt', file: gt.cpo071Fixtures.shadowed_receipt },
      { key: 'yellow_paper', file: gt.cpo071Fixtures.yellow_paper },
      { key: 'low_light', file: gt.cpo071Fixtures.low_light },
    ];

    for (const c of cases) {
      const url = `/test/fixtures/scans/${c.file}`;
      const before = await loadImageMetrics(url);
      const enhancedSrc = await adapter.applyFilter(url, 'auto');
      expect(enhancedSrc).to.be.a('string').and.match(/^data:image\//);
      const after = await loadImageMetrics(enhancedSrc);

      // Paper background (p85 luminance) must brighten and approach clean white
      expect(after.p85, `${c.key} p85 should brighten (${before.p85} -> ${after.p85})`)
        .to.be.greaterThan(before.p85);
      expect(after.p85, `${c.key} p85 should reach crisp paper level`)
        .to.be.at.least(220);

      // Yellow paper colour cast must decrease noticeably
      if (c.key === 'yellow_paper') {
        expect(after.yellowCast, `yellow_paper cast should decrease (${before.yellowCast.toFixed(1)} -> ${after.yellowCast.toFixed(1)})`)
          .to.be.lessThan(before.yellowCast * 0.65);
      }
    }
  });

  it('switches between Original, Auto, Gray, and B&W non-destructively in <copio-scanner>', async () => {
    const lic = await enableTestCommercialLicense({ tier: 'pro' });
    try {
      const scanner = document.createElement('copio-scanner');
      scanner.storage = new MemoryStorageAdapter();
      scanner.setAttribute('mode', 'single');
      container.appendChild(scanner);

      const file = await createColorTestFile();
      await scanner.addFiles([file]);

      const [initial] = await scanner.getPages();
      const origUrl = initial.originalSrc;

      const waitForFilter = async (expected) => {
        for (let i = 0; i < 40; i++) {
          const [p] = await scanner.getPages();
          if (p?.edits?.filter === expected) return p;
          await new Promise((r) => setTimeout(r, 25));
        }
        const [p] = await scanner.getPages();
        return p;
      };

      // Auto
      scanner.shadowRoot.getElementById('btn-filter-auto').click();
      let page = await waitForFilter('auto');
      expect(page.edits.filter).to.equal('auto');
      expect(page.originalSrc).to.equal(origUrl);
      expect(scanner.shadowRoot.getElementById('btn-filter-auto').getAttribute('aria-pressed')).to.equal('true');

      // Grayscale
      scanner.shadowRoot.getElementById('btn-filter-grayscale').click();
      page = await waitForFilter('grayscale');
      expect(page.edits.filter).to.equal('grayscale');
      expect(page.originalSrc).to.equal(origUrl);
      expect(scanner.shadowRoot.getElementById('btn-filter-grayscale').getAttribute('aria-pressed')).to.equal('true');

      // B&W
      scanner.shadowRoot.getElementById('btn-filter-bw-pill').click();
      page = await waitForFilter('bw');
      expect(page.edits.filter).to.equal('bw');
      expect(page.originalSrc).to.equal(origUrl);

      // Original (restores cleanly)
      scanner.shadowRoot.getElementById('btn-filter-original').click();
      page = await waitForFilter('none');
      expect(page.edits.filter).to.equal('none');
      expect(page.originalSrc).to.equal(origUrl);
    } finally {
      lic.restore();
    }
  });

  it('gates Auto and Gray pills in Community mode and shows commercial upgrade notice', async () => {
    const scanner = document.createElement('copio-scanner');
    scanner.storage = new MemoryStorageAdapter();
    scanner.setAttribute('mode', 'single');
    container.appendChild(scanner);

    const file = await createColorTestFile();
    await scanner.addFiles([file]);

    scanner.shadowRoot.getElementById('btn-filter-auto').click();
    await new Promise((r) => setTimeout(r, 30));

    const notice = scanner.shadowRoot.querySelector('[data-commercial-notice="true"]');
    expect(notice).to.exist;
    expect(notice.getAttribute('data-feature')).to.equal('filter');

    const [page] = await scanner.getPages();
    expect(page.edits.filter).to.equal('none');
  });
});
