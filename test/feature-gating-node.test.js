// SPDX-License-Identifier: AGPL-3.0
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import {
  generateLicenseKeyPair,
  signLicensePayload,
} from '../sdk/license-token.js';
import {
  LicenseManager,
  FEATURE_TIERS,
  normalizeFeatureName,
  getRequiredTierForFeature,
  isFeatureLicensedForTier,
  LICENSE_UPGRADE_URL,
} from '../sdk/license.js';
import { CopioEngine, MemoryStorageAdapter } from '../sdk/core.js';

async function createTestKeySet(buildDate = '2026-12-15T00:00:00.000Z') {
  const pair = await generateLicenseKeyPair();
  const keyId = 'k-gate-test';
  LicenseManager.configure({
    publicKeys: { [keyId]: pair.publicKeyBase64Url },
    buildDate,
    silent: true,
  });

  /**
   * @param {'indie' | 'pro' | 'enterprise'} tier
   * @param {string} [updatesUntil='2027-12-15']
   */
  const issue = async (tier, updatesUntil = '2027-12-15') => {
    const { token } = await signLicensePayload(
      {
        keyId,
        customer: `Gate Test (${tier})`,
        tier,
        issuedAt: '2026-12-01',
        updatesUntil,
      },
      pair.privateKey,
    );
    return token;
  };

  return { pair, keyId, issue };
}

describe('CPO-054: Tier-based feature gating (Node)', () => {
  beforeEach(() => {
    LicenseManager.reset();
  });

  afterEach(() => {
    LicenseManager.reset();
  });

  it('normalizes feature aliases and classifies Community vs Commercial tiers', () => {
    assert.equal(normalizeFeatureName('B&W'), 'filter');
    assert.equal(normalizeFeatureName('bw'), 'filter');
    assert.equal(normalizeFeatureName('searchable-pdf'), 'pdf-searchable');
    assert.equal(normalizeFeatureName('multi-page-pdf'), 'pdf-multipage');
    assert.equal(normalizeFeatureName('pdf_import'), 'pdf-import');

    // Community features
    for (const f of ['crop', 'rotate', 'export', 'pdf', 'theming', 'handoff', 'edge-detection']) {
      assert.equal(getRequiredTierForFeature(f), 'community', `${f} should be community`);
      assert.equal(isFeatureLicensedForTier(f, 'community'), true);
      assert.equal(isFeatureLicensedForTier(f, 'indie'), true);
    }

    // Commercial features
    for (const f of ['ocr', 'filter', 'bw', 'pdf-searchable', 'pdf-multipage', 'pdf-import', 'zip', 'sync']) {
      assert.equal(getRequiredTierForFeature(f), 'indie', `${f} should require commercial tier`);
      assert.equal(isFeatureLicensedForTier(f, 'community'), false);
      assert.equal(isFeatureLicensedForTier(f, 'indie'), true);
      assert.equal(isFeatureLicensedForTier(f, 'pro'), true);
      assert.equal(isFeatureLicensedForTier(f, 'enterprise'), true);
    }

    assert.ok(Object.isFrozen(FEATURE_TIERS));
  });

  it('central isEnabled(feature) combines developer config AND licence tier', async () => {
    const { issue } = await createTestKeySet();

    // Community mode with default config
    const engine = new CopioEngine({ storage: new MemoryStorageAdapter() });
    assert.equal(engine.isEnabled('crop'), true);
    assert.equal(engine.isEnabled('rotate'), true);
    assert.equal(engine.isEnabled('export'), true);
    assert.equal(engine.isEnabled('pdf'), true);
    assert.equal(engine.isEnabled('theming'), true);

    assert.equal(engine.isEnabled('ocr'), false);
    assert.equal(engine.isEnabled('filter'), false);
    assert.equal(engine.isEnabled('bw'), false);
    assert.equal(engine.isEnabled('zip'), false);
    assert.equal(engine.isEnabled('sync'), false);
    assert.equal(engine.isEnabled('pdf-searchable'), false);
    assert.equal(engine.isEnabled('pdf-multipage'), false);
    assert.equal(engine.isEnabled('pdf-import'), false);

    assert.equal(engine.getFeatureGateReason('ocr'), 'commercial');
    assert.equal(engine.getFeatureGateReason('filter'), 'commercial');
    assert.equal(engine.getFeatureGateReason('crop'), null);

    // Developer config disables OCR even before licence is set
    engine.ocr = false;
    assert.equal(engine.getFeatureGateReason('ocr'), 'disabled');
    assert.equal(engine.isEnabled('ocr'), false);

    // Activate valid commercial key: config-enabled features unlock, config-disabled stays disabled
    const proToken = await issue('pro');
    await LicenseManager.setLicenseKey(proToken);

    assert.equal(engine.isEnabled('ocr'), false); // still disabled by developer config
    assert.equal(engine.getFeatureGateReason('ocr'), 'disabled');
    assert.equal(engine.isEnabled('filter'), true);
    assert.equal(engine.isEnabled('bw'), true);
    assert.equal(engine.isEnabled('zip'), true);
    assert.equal(engine.isEnabled('sync'), true);
    assert.equal(engine.isEnabled('pdf-multipage'), true);
    assert.equal(engine.isEnabled('pdf-import'), true);
    assert.equal(engine.isEnabled('pdf-searchable'), false); // requires ocr config too

    // Re-enable OCR in config -> now both ocr and pdf-searchable unlock
    engine.ocr = true;
    assert.equal(engine.isEnabled('ocr'), true);
    assert.equal(engine.isEnabled('pdf-searchable'), true);
    assert.equal(engine.getFeatureGateReason('ocr'), null);
  });

  it('Community mode blocks all commercial features and NEVER invokes their adapters/loaders', async () => {
    const calls = {
      ocr: 0,
      pdfExport: 0,
      pdfImport: 0,
      zipExport: 0,
      sync: 0,
      imageProcessor: 0,
    };

    const spyOcr = {
      recognizeDocumentPages: async () => {
        calls.ocr += 1;
        return { combinedText: 'SHOULD NOT RUN', pagesResults: [], averageConfidence: 1 };
      },
    };
    const spyPdf = {
      exportDocumentAsPdf: async () => {
        calls.pdfExport += 1;
        return new Blob(['%PDF-1.4'], { type: 'application/pdf' });
      },
      renderPdfPagesToDataUrls: async () => {
        calls.pdfImport += 1;
        return ['data:image/png;base64,abc'];
      },
    };
    const spyExport = {
      exportDocumentAsImages: async () => {
        calls.zipExport += 1;
        return new Blob(['PK'], { type: 'application/zip' });
      },
    };
    class SpySyncManager {
      constructor() {
        calls.sync += 1;
      }
    }
    const spyImageProcessor = {
      renderEdits: async (src) => {
        calls.imageProcessor += 1;
        return src;
      },
    };

    const engine = new CopioEngine({
      storage: new MemoryStorageAdapter(),
      services: {
        ocr: spyOcr,
        pdf: spyPdf,
        export: spyExport,
        sync: SpySyncManager,
        imageProcessor: spyImageProcessor,
      },
    });

    const doc = await engine.createDocument('Gate Test Doc', [
      { id: 'p1', src: 'data:image/png;base64,AAA', originalSrc: 'data:image/png;base64,AAA', edits: {} },
      { id: 'p2', src: 'data:image/png;base64,BBB', originalSrc: 'data:image/png;base64,BBB', edits: {} },
    ]);

    // 1. OCR blocked before calling adapter
    await assert.rejects(
      () => engine.runOcr(doc.id),
      (err) => err.code === 'COMMERCIAL_LICENSE_REQUIRED' && err.feature === 'ocr' && err.upgradeUrl === LICENSE_UPGRADE_URL,
    );
    assert.equal(calls.ocr, 0);

    // 2. Sauvola B&W filter blocked before calling imageProcessor
    await assert.rejects(
      () => engine.applyEdit(doc.id, 'p1', { filter: 'bw' }),
      (err) => err.code === 'COMMERCIAL_LICENSE_REQUIRED' && err.feature === 'filter',
    );
    assert.equal(calls.imageProcessor, 0);

    // Rotate (Community) still works!
    await engine.applyEdit(doc.id, 'p1', { rotate: 90 });
    assert.equal(calls.imageProcessor, 1);

    // 3. Multi-page PDF export blocked before calling PDF adapter
    await assert.rejects(
      () => engine.exportPdf(doc.id),
      (err) => err.code === 'COMMERCIAL_LICENSE_REQUIRED' && err.feature === 'pdf-multipage',
    );
    assert.equal(calls.pdfExport, 0);

    // 4. Searchable PDF export blocked even for 1 page
    await assert.rejects(
      () => engine.exportPdf([doc.pages[0]], { searchable: true }),
      (err) => err.code === 'COMMERCIAL_LICENSE_REQUIRED' && err.feature === 'pdf-searchable',
    );
    assert.equal(calls.pdfExport, 0);

    // Single-page non-searchable PDF export (Community) still works!
    const singlePdf = await engine.exportPdf([doc.pages[0]], { searchable: false });
    assert.ok(singlePdf instanceof Blob);
    assert.equal(calls.pdfExport, 1);

    // 5. PDF import blocked before calling PDF adapter
    const fakePdfFile = new Blob(['%PDF-1.4'], { type: 'application/pdf' });
    await assert.rejects(
      () => engine.addFiles([fakePdfFile], doc.id),
      (err) => err.code === 'COMMERCIAL_LICENSE_REQUIRED' && err.feature === 'pdf-import',
    );
    assert.equal(calls.pdfImport, 0);

    // 6. ZIP export blocked before calling export adapter
    await assert.rejects(
      () => engine.exportZip(doc.id),
      (err) => err.code === 'COMMERCIAL_LICENSE_REQUIRED' && err.feature === 'zip',
    );
    assert.equal(calls.zipExport, 0);

    // 7. P2P Sync blocked before instantiating SyncManager
    await assert.rejects(
      () => engine.sync(),
      (err) => err.code === 'COMMERCIAL_LICENSE_REQUIRED' && err.feature === 'sync',
    );
    assert.equal(calls.sync, 0);
  });

  it('valid commercial key (indie / pro / enterprise) unlocks all commercial features', async () => {
    const { issue } = await createTestKeySet();

    for (const tier of /** @type {const} */ (['indie', 'pro', 'enterprise'])) {
      const token = await issue(tier);
      const calls = { ocr: 0, pdfExport: 0, pdfImport: 0, zipExport: 0, sync: 0 };

      const engine = new CopioEngine({
        storage: new MemoryStorageAdapter(),
        licenseKey: token,
        services: {
          ocr: {
            recognizeDocumentPages: async () => {
              calls.ocr += 1;
              return { combinedText: 'OK', pagesResults: [], averageConfidence: 95 };
            },
          },
          pdf: {
            exportDocumentAsPdf: async () => {
              calls.pdfExport += 1;
              return new Blob(['%PDF-1.4'], { type: 'application/pdf' });
            },
            renderPdfPagesToDataUrls: async () => {
              calls.pdfImport += 1;
              return ['data:image/png;base64,PAGE1'];
            },
          },
          export: {
            exportDocumentAsImages: async () => {
              calls.zipExport += 1;
              return new Blob(['PK'], { type: 'application/zip' });
            },
          },
          sync: class {
            constructor() {
              calls.sync += 1;
            }
          },
          imageProcessor: {
            renderEdits: async (src) => src,
          },
        },
      });

      const status = await engine.whenLicenseReady();
      assert.equal(status.valid, true);
      assert.equal(status.tier, tier);

      const doc = await engine.createDocument(`Doc ${tier}`, [
        { id: 'p1', src: 'data:image/png;base64,AAA', originalSrc: 'data:image/png;base64,AAA', edits: {} },
        { id: 'p2', src: 'data:image/png;base64,BBB', originalSrc: 'data:image/png;base64,BBB', edits: {} },
      ]);

      await engine.runOcr(doc.id);
      await engine.applyEdit(doc.id, 'p1', { filter: 'bw' });
      await engine.exportPdf(doc.id, { searchable: true });
      await engine.addFiles([new Blob(['%PDF-1.4'], { type: 'application/pdf' })], doc.id);
      await engine.exportZip(doc.id);
      await engine.sync();

      assert.deepEqual(calls, {
        ocr: 1,
        pdfExport: 1,
        pdfImport: 1,
        zipExport: 1,
        sync: 1,
      });
    }
  });

  it('expired-for-build and invalid keys degrade to Community mode and re-gate features', async () => {
    const { issue } = await createTestKeySet('2028-06-01T00:00:00.000Z');
    const expiredToken = await issue('pro', '2027-12-15');

    const engine = new CopioEngine({
      storage: new MemoryStorageAdapter(),
      licenseKey: expiredToken,
    });
    const status = await engine.whenLicenseReady();
    assert.equal(status.state, 'expired');
    assert.equal(engine.isEnabled('ocr'), false);
    assert.equal(engine.isEnabled('filter'), false);
    assert.equal(engine.getFeatureGateReason('ocr'), 'commercial');
    assert.equal(engine.isEnabled('crop'), true);
  });
});
