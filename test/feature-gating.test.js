// SPDX-License-Identifier: AGPL-3.0
import { expect } from '@esm-bundle/chai';
import { LicenseManager, COPIO_EVENTS, MemoryStorageAdapter } from '../sdk/index.js';
import '../sdk/scanner.js';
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

describe('CPO-054: Feature Gating by Tier in <copio-scanner>', () => {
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

  it('shows tasteful "Requires Copio Commercial" affordance on B&W and OCR buttons in Community mode without hiding them', async () => {
    const scanner = document.createElement('copio-scanner');
    scanner.storage = new MemoryStorageAdapter();
    container.appendChild(scanner);

    const file = await createDummyImageFile();
    await scanner.addFiles([file]);

    expect(scanner.isEnabled('crop')).to.be.true;
    expect(scanner.isEnabled('rotate')).to.be.true;
    expect(scanner.isEnabled('filter')).to.be.false;
    expect(scanner.isEnabled('ocr')).to.be.false;
    expect(scanner.getFeatureGateReason('filter')).to.equal('commercial');
    expect(scanner.getFeatureGateReason('ocr')).to.equal('commercial');

    const btnBw = scanner.shadowRoot.getElementById('btn-filter-bw-pill');
    const btnOcr = scanner.shadowRoot.getElementById('btn-ocr');

    // Visible with PRO badge and locked affordance (not silently hidden!)
    expect(btnBw.style.display).to.not.equal('none');
    expect(btnBw.getAttribute('data-commercial-locked')).to.equal('true');
    expect(btnBw.classList.contains('copio-tool-btn--locked')).to.be.true;
    expect(btnBw.title).to.include('Requires Copio Commercial');
    expect(btnBw.querySelector('.copio-commercial-badge').style.display).to.not.equal('none');

    expect(btnOcr.style.display).to.not.equal('none');
    expect(btnOcr.getAttribute('data-commercial-locked')).to.equal('true');
    expect(btnOcr.classList.contains('copio-tool-btn--locked')).to.be.true;
    expect(btnOcr.title).to.include('Requires Copio Commercial');
    expect(btnOcr.querySelector('.copio-commercial-badge').style.display).to.not.equal('none');
  });

  it('hides gated buttons when explicitly disabled by developer config', async () => {
    const scanner = document.createElement('copio-scanner');
    scanner.storage = new MemoryStorageAdapter();
    scanner.setAttribute('features', 'crop rotate');
    container.appendChild(scanner);

    const file = await createDummyImageFile();
    await scanner.addFiles([file]);

    expect(scanner.getFeatureGateReason('filter')).to.equal('disabled');
    expect(scanner.getFeatureGateReason('ocr')).to.equal('disabled');

    const btnBw = scanner.shadowRoot.getElementById('btn-filter-bw-pill');
    const btnOcr = scanner.shadowRoot.getElementById('btn-ocr');
    expect(btnBw.style.display).to.equal('none');
    expect(btnOcr.style.display).to.equal('none');
  });

  it('clicking locked B&W or OCR buttons shows commercial upgrade notice and never loads OCR or applies B&W', async () => {
    let ocrCalled = false;
    const scanner = document.createElement('copio-scanner');
    scanner.storage = new MemoryStorageAdapter();
    container.appendChild(scanner);
    scanner.engine.setService('ocr', {
      recognizeDocumentPages: async () => {
        ocrCalled = true;
        return { combinedText: 'nope', pagesResults: [], averageConfidence: 0 };
      },
    });

    const file = await createDummyImageFile();
    await scanner.addFiles([file]);

    // Click locked B&W button
    const btnBw = scanner.shadowRoot.getElementById('btn-filter-bw-pill');
    btnBw.click();
    await new Promise((r) => setTimeout(r, 20));

    let notice = scanner.shadowRoot.querySelector('[data-commercial-notice="true"]');
    expect(notice).to.exist;
    expect(notice.getAttribute('data-feature')).to.equal('filter');
    expect(notice.textContent).to.include('requires Copio Commercial');
    expect(notice.querySelector('a.copio-btn-toast-upgrade')).to.exist;

    const [page] = await scanner.getPages();
    expect(page.edits.filter).to.equal('none');

    // Click locked OCR button
    const btnOcr = scanner.shadowRoot.getElementById('btn-ocr');
    btnOcr.click();
    await new Promise((r) => setTimeout(r, 20));

    notice = scanner.shadowRoot.querySelector('[data-commercial-notice="true"]');
    expect(notice).to.exist;
    expect(notice.getAttribute('data-feature')).to.equal('ocr');
    expect(notice.textContent).to.include('requires Copio Commercial');
    expect(ocrCalled).to.be.false;
    expect(scanner.shadowRoot.getElementById('ocr-sheet').style.display).to.equal('none');
  });

  it('programmatic commercial calls reject with COMMERCIAL_LICENSE_REQUIRED and emit copio:error in Community mode', async () => {
    const scanner = document.createElement('copio-scanner');
    scanner.storage = new MemoryStorageAdapter();
    container.appendChild(scanner);

    const file = await createDummyImageFile();
    await scanner.addFiles([file]);

    let lastErrorEvent = null;
    scanner.addEventListener(COPIO_EVENTS.ERROR, (e) => {
      lastErrorEvent = e.detail;
    });

    let caught = null;
    try {
      await scanner.ocr();
    } catch (err) {
      caught = err;
    }
    expect(caught).to.exist;
    expect(caught.code).to.equal('COMMERCIAL_LICENSE_REQUIRED');
    expect(lastErrorEvent).to.exist;
    expect(lastErrorEvent.code).to.equal('COMMERCIAL_LICENSE_REQUIRED');
  });

  it('dynamically unlocks B&W and OCR buttons and removes PRO badges when a valid commercial key is set', async () => {
    const scanner = document.createElement('copio-scanner');
    scanner.storage = new MemoryStorageAdapter();
    container.appendChild(scanner);

    const file = await createDummyImageFile();
    await scanner.addFiles([file]);

    const btnBw = scanner.shadowRoot.getElementById('btn-filter-bw-pill');
    const btnOcr = scanner.shadowRoot.getElementById('btn-ocr');
    expect(btnBw.getAttribute('data-commercial-locked')).to.equal('true');
    expect(btnOcr.getAttribute('data-commercial-locked')).to.equal('true');

    // Activate valid commercial licence dynamically
    const lic = await enableTestCommercialLicense({ tier: 'pro' });
    try {
      await scanner.whenLicenseReady();
      // Wait a microtask for reactive #syncView()
      await new Promise((r) => setTimeout(r, 30));

      expect(scanner.isEnabled('filter')).to.be.true;
      expect(scanner.isEnabled('ocr')).to.be.true;
      expect(btnBw.hasAttribute('data-commercial-locked')).to.be.false;
      expect(btnBw.classList.contains('copio-tool-btn--locked')).to.be.false;
      expect(btnBw.querySelector('.copio-commercial-badge').style.display).to.equal('none');

      expect(btnOcr.hasAttribute('data-commercial-locked')).to.be.false;
      expect(btnOcr.classList.contains('copio-tool-btn--locked')).to.be.false;
      expect(btnOcr.querySelector('.copio-commercial-badge').style.display).to.equal('none');

      // B&W toggle now applies Sauvola filter!
      await scanner.toggleActivePageBw();
      const [page] = await scanner.getPages();
      expect(page.edits.filter).to.equal('bw');
    } finally {
      lic.restore();
    }
  });
});
