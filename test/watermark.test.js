// SPDX-License-Identifier: AGPL-3.0
import { expect } from '@esm-bundle/chai';
import { LicenseManager, MemoryStorageAdapter } from '../sdk/index.js';
import { generateLicenseKeyPair, signLicensePayload } from '../sdk/license-token.js';
import '../sdk/scanner.js';
import '../sdk/handoff.js';
import { enableTestCommercialLicense } from './mocks/test-license.js';

async function createDummyImageFile(name = 'sample.png') {
  const canvas = document.createElement('canvas');
  canvas.width = 40;
  canvas.height = 40;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, 40, 40);
  ctx.fillStyle = '#111111';
  ctx.fillRect(8, 8, 24, 24);
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
  return new File([blob], name, { type: 'image/png' });
}

function rectsOverlap(a, b, tolerance = 1) {
  return !(
    a.right <= b.left + tolerance ||
    a.left >= b.right - tolerance ||
    a.bottom <= b.top + tolerance ||
    a.top >= b.bottom - tolerance
  );
}

describe('CPO-055: "Powered by Copio" Watermark in <copio-scanner>', () => {
  let container;

  beforeEach(() => {
    LicenseManager.reset();
    LicenseManager.configure({ silent: true });
    container = document.createElement('div');
    document.body.appendChild(container);
  });

  afterEach(() => {
    LicenseManager.reset();
    container.remove();
  });

  it('renders a non-obstructive "Powered by Copio" badge linking to the site in Community mode', async () => {
    const scanner = document.createElement('copio-scanner');
    scanner.storage = new MemoryStorageAdapter();
    container.appendChild(scanner);

    const watermark = scanner.shadowRoot.getElementById('copio-watermark');
    expect(watermark).to.exist;
    expect(watermark.getAttribute('data-copio-watermark')).to.equal('true');
    expect(watermark.textContent.replace(/\s+/g, ' ').trim()).to.equal('Powered by Copio');

    const link = watermark.querySelector('a.copio-watermark-link');
    expect(link).to.exist;
    expect(link.getAttribute('href')).to.equal('https://copio.netlify.app');
    expect(link.getAttribute('target')).to.equal('_blank');
    expect(link.getAttribute('rel')).to.include('noopener');
  });

  const CONTAINER_SIZES = [
    { name: '280x240 Ultra-Compact', width: 280, height: 240 },
    { name: '360x640 Compact Modal', width: 360, height: 640 },
    { name: '400x800 Narrow Drawer', width: 400, height: 800 },
    { name: '480x800 Sidebar Drawer', width: 480, height: 800 },
    { name: '800x500 Wide Embed', width: 800, height: 500 },
    { name: '1024x768 Full View', width: 1024, height: 768 },
  ];

  for (const size of CONTAINER_SIZES) {
    it(`stays visible and does not block controls at ${size.name} (${size.width}x${size.height})`, async () => {
      const frame = document.createElement('div');
      frame.style.position = 'relative';
      frame.style.width = `${size.width}px`;
      frame.style.height = `${size.height}px`;
      frame.style.overflow = 'hidden';
      container.appendChild(frame);

      const scanner = document.createElement('copio-scanner');
      scanner.storage = new MemoryStorageAdapter();
      frame.appendChild(scanner);

      const frameRect = frame.getBoundingClientRect();
      const watermark = scanner.shadowRoot.getElementById('copio-watermark');
      expect(watermark).to.exist;

      const wmRect = watermark.getBoundingClientRect();
      expect(wmRect.width).to.be.greaterThan(0);
      expect(wmRect.height).to.be.greaterThan(0);
      expect(wmRect.height).to.be.at.most(36);
      expect(wmRect.left).to.be.at.least(frameRect.left - 1);
      expect(wmRect.right).to.be.at.most(frameRect.right + 1);
      expect(wmRect.bottom).to.be.at.most(frameRect.bottom + 1);
      expect(frame.scrollWidth).to.be.at.most(frame.clientWidth + 1);

      // Viewfinder controls must not be overlapped
      const shutterRect = scanner.shadowRoot.getElementById('btn-shutter').getBoundingClientRect();
      const importRect = scanner.shadowRoot.getElementById('btn-import-file').getBoundingClientRect();
      expect(rectsOverlap(wmRect, shutterRect)).to.be.false;
      expect(rectsOverlap(wmRect, importRect)).to.be.false;

      // Switch to workbench stage and verify watermark remains visible without blocking toolbar controls
      const file = await createDummyImageFile();
      await scanner.addFiles([file]);
      await new Promise((r) => setTimeout(r, 20));

      const wmWorkbenchRect = watermark.getBoundingClientRect();
      expect(wmWorkbenchRect.width).to.be.greaterThan(0);
      expect(wmWorkbenchRect.height).to.be.greaterThan(0);
      expect(wmWorkbenchRect.bottom).to.be.at.most(frameRect.bottom + 1);

      const primaryCtaRect = scanner.shadowRoot.getElementById('btn-primary-complete').getBoundingClientRect();
      const cropRect = scanner.shadowRoot.getElementById('btn-crop').getBoundingClientRect();
      expect(rectsOverlap(wmWorkbenchRect, primaryCtaRect)).to.be.false;
      expect(rectsOverlap(wmWorkbenchRect, cropRect)).to.be.false;
    });
  }

  it('is absent on mount when a valid commercial key is already active globally', async () => {
    const lic = await enableTestCommercialLicense({ tier: 'indie' });
    try {
      const scanner = document.createElement('copio-scanner');
      scanner.storage = new MemoryStorageAdapter();
      container.appendChild(scanner);

      await scanner.whenLicenseReady();
      expect(scanner.shadowRoot.getElementById('copio-watermark')).to.be.null;
    } finally {
      lic.restore();
    }
  });

  it('removes the watermark dynamically when a valid global key is activated and restores it when cleared', async () => {
    const scanner = document.createElement('copio-scanner');
    scanner.storage = new MemoryStorageAdapter();
    container.appendChild(scanner);

    expect(scanner.shadowRoot.getElementById('copio-watermark')).to.exist;

    const lic = await enableTestCommercialLicense({ tier: 'pro' });
    try {
      await scanner.whenLicenseReady();
      await new Promise((r) => setTimeout(r, 30));
      expect(scanner.shadowRoot.getElementById('copio-watermark')).to.be.null;
    } finally {
      lic.restore();
    }

    await new Promise((r) => setTimeout(r, 30));
    expect(scanner.shadowRoot.getElementById('copio-watermark')).to.exist;
  });

  it('hides the watermark per-instance when license-key attribute is valid without affecting unlicensed siblings', async () => {
    const keyId = 'k-test-per-instance';
    const pair = await generateLicenseKeyPair();
    LicenseManager.configure({
      publicKeys: { [keyId]: pair.publicKeyBase64Url },
      buildDate: '2026-12-15T00:00:00.000Z',
      silent: true,
    });
    const { token } = await signLicensePayload(
      {
        keyId,
        customer: 'Per Instance Co',
        tier: 'enterprise',
        issuedAt: '2026-12-01',
        updatesUntil: '2027-12-15',
      },
      pair.privateKey,
    );

    const licensedScanner = document.createElement('copio-scanner');
    licensedScanner.storage = new MemoryStorageAdapter();
    licensedScanner.setAttribute('license-key', token);

    const communityScanner = document.createElement('copio-scanner');
    communityScanner.storage = new MemoryStorageAdapter();

    container.appendChild(licensedScanner);
    container.appendChild(communityScanner);

    await licensedScanner.whenLicenseReady();
    await new Promise((r) => setTimeout(r, 30));

    expect(licensedScanner.shadowRoot.getElementById('copio-watermark')).to.be.null;
    expect(communityScanner.shadowRoot.getElementById('copio-watermark')).to.exist;
  });

  it('keeps the watermark visible when an invalid or expired key is provided', async () => {
    const keyId = 'k-test-expired';
    const pair = await generateLicenseKeyPair();
    LicenseManager.configure({
      publicKeys: { [keyId]: pair.publicKeyBase64Url },
      buildDate: '2026-12-15T00:00:00.000Z',
      silent: true,
    });
    const { token: expiredToken } = await signLicensePayload(
      {
        keyId,
        customer: 'Expired Co',
        tier: 'pro',
        issuedAt: '2025-01-01',
        updatesUntil: '2026-01-01',
      },
      pair.privateKey,
    );

    const scanner = document.createElement('copio-scanner');
    scanner.storage = new MemoryStorageAdapter();
    scanner.setAttribute('license-key', 'copio_lic_v1.invalid.token');
    container.appendChild(scanner);

    await scanner.whenLicenseReady();
    await new Promise((r) => setTimeout(r, 20));
    expect(scanner.shadowRoot.getElementById('copio-watermark')).to.exist;

    scanner.setAttribute('license-key', expiredToken);
    await scanner.whenLicenseReady();
    await new Promise((r) => setTimeout(r, 20));
    expect(scanner.shadowRoot.getElementById('copio-watermark')).to.exist;
  });
});

describe('CPO-055: "Powered by Copio" Watermark in <copio-handoff>', () => {
  let container;

  beforeEach(() => {
    LicenseManager.reset();
    LicenseManager.configure({ silent: true });
    container = document.createElement('div');
    document.body.appendChild(container);
  });

  afterEach(() => {
    LicenseManager.reset();
    container.remove();
  });

  it('renders the "Powered by Copio" badge flush at the bottom of <copio-handoff> in Community mode without overlapping controls', async () => {
    const frame = document.createElement('div');
    frame.style.position = 'relative';
    frame.style.width = '420px';
    frame.style.minHeight = '640px';
    frame.style.display = 'flex';
    frame.style.flexDirection = 'column';
    container.appendChild(frame);

    const handoff = document.createElement('copio-handoff');
    handoff.style.minHeight = '640px';
    handoff.style.flex = '1';
    handoff.setAttribute('transport', 'loopback');
    frame.appendChild(handoff);

    const watermark = handoff.shadowRoot.getElementById('copio-watermark');
    expect(watermark).to.exist;
    expect(watermark.textContent.replace(/\s+/g, ' ').trim()).to.equal('Powered by Copio');
    const link = watermark.querySelector('a.copio-watermark-link');
    expect(link).to.exist;
    expect(link.getAttribute('href')).to.equal('https://copio.netlify.app');

    const handoffRect = handoff.getBoundingClientRect();
    const wmRect = watermark.getBoundingClientRect();
    expect(wmRect.width).to.be.greaterThan(0);
    expect(wmRect.height).to.be.greaterThan(0);
    // Watermark must sit flush at the bottom floor of <copio-handoff> (no trailing gap)
    expect(Math.abs(handoffRect.bottom - wmRect.bottom)).to.be.at.most(2);

    const uploadBtn = handoff.shadowRoot.querySelector('.copio-handoff-upload-btn');
    expect(uploadBtn).to.exist;
    expect(rectsOverlap(wmRect, uploadBtn.getBoundingClientRect())).to.be.false;
  });

  it('removes the watermark from <copio-handoff> with a valid commercial key (global or per-instance) and restores it when cleared', async () => {
    const handoff = document.createElement('copio-handoff');
    handoff.setAttribute('transport', 'loopback');
    container.appendChild(handoff);

    expect(handoff.shadowRoot.getElementById('copio-watermark')).to.exist;

    const lic = await enableTestCommercialLicense({ tier: 'pro' });
    try {
      await handoff.whenLicenseReady();
      await new Promise((r) => setTimeout(r, 30));
      expect(handoff.shadowRoot.getElementById('copio-watermark')).to.be.null;
    } finally {
      lic.restore();
    }

    await new Promise((r) => setTimeout(r, 30));
    expect(handoff.shadowRoot.getElementById('copio-watermark')).to.exist;
  });
});
