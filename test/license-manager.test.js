// SPDX-License-Identifier: AGPL-3.0
import { expect } from '@esm-bundle/chai';
import {
  generateLicenseKeyPair,
  signLicensePayload,
} from '../sdk/license-token.js';
import { LicenseManager } from '../sdk/index.js';
import '../sdk/scanner.js';

describe('CPO-053: LicenseManager & <copio-scanner> browser integration', () => {
  let container;

  beforeEach(() => {
    LicenseManager.reset();
    container = document.createElement('div');
    document.body.appendChild(container);
  });

  afterEach(() => {
    LicenseManager.reset();
    container.remove();
  });

  it('verifies a global LicenseManager key and reflects tier on <copio-scanner>', async () => {
    const pair = await generateLicenseKeyPair();
    LicenseManager.configure({
      publicKeys: { 'k-browser': pair.publicKeyBase64Url },
      buildDate: '2026-12-15T00:00:00.000Z',
      silent: true,
    });

    const { token } = await signLicensePayload(
      {
        keyId: 'k-browser',
        customer: 'Browser Corp',
        tier: 'pro',
        issuedAt: '2026-12-01',
        updatesUntil: '2027-12-01',
      },
      pair.privateKey,
    );

    await LicenseManager.setLicenseKey(token);

    const scanner = document.createElement('copio-scanner');
    container.appendChild(scanner);

    const status = await scanner.whenLicenseReady();
    expect(status.valid).to.be.true;
    expect(status.state).to.equal('valid');
    expect(scanner.licenseTier).to.equal('pro');
    expect(scanner.licenseStatus.customer).to.equal('Browser Corp');
  });

  it('supports per-instance license-key attribute overriding global key', async () => {
    const pair = await generateLicenseKeyPair();
    LicenseManager.configure({
      publicKeys: { 'k-attr': pair.publicKeyBase64Url },
      buildDate: '2026-12-15T00:00:00.000Z',
      silent: true,
    });

    const { token: indieToken } = await signLicensePayload(
      {
        keyId: 'k-attr',
        customer: 'Global Indie',
        tier: 'indie',
        issuedAt: '2026-12-01',
        updatesUntil: '2027-12-01',
      },
      pair.privateKey,
    );
    const { token: entToken } = await signLicensePayload(
      {
        keyId: 'k-attr',
        customer: 'Per-Instance Ent',
        tier: 'enterprise',
        issuedAt: '2026-12-01',
        updatesUntil: '2027-12-01',
      },
      pair.privateKey,
    );

    await LicenseManager.setLicenseKey(indieToken);

    const scanner = document.createElement('copio-scanner');
    scanner.setAttribute('license-key', entToken);
    container.appendChild(scanner);

    const status = await scanner.whenLicenseReady();
    expect(status.valid).to.be.true;
    expect(scanner.licenseTier).to.equal('enterprise');
    expect(LicenseManager.getTier()).to.equal('indie');

    // Removing instance key falls back to global key
    scanner.licenseKey = '';
    const fallbackStatus = await scanner.whenLicenseReady();
    expect(fallbackStatus.valid).to.be.true;
    expect(scanner.licenseTier).to.equal('indie');
  });

  it('never throws or breaks <copio-scanner> on malformed or expired keys and degrades to community', async () => {
    const pair = await generateLicenseKeyPair();
    LicenseManager.configure({
      publicKeys: { 'k-bad': pair.publicKeyBase64Url },
      buildDate: '2028-06-01T00:00:00.000Z',
      silent: true,
    });

    const scanner = document.createElement('copio-scanner');
    scanner.setAttribute('license-key', 'totally-invalid-key-value');
    container.appendChild(scanner);

    const invalidStatus = await scanner.whenLicenseReady();
    expect(invalidStatus.state).to.equal('invalid');
    expect(invalidStatus.valid).to.be.false;
    expect(scanner.licenseTier).to.equal('community');
    // Scanner DOM mounted cleanly despite bad key
    expect(scanner.shadowRoot).to.exist;
    expect(scanner.shadowRoot.querySelector('.copio-scanner-container')).to.exist;

    // Now test an expired key on the same scanner
    const { token: expiredToken } = await signLicensePayload(
      {
        keyId: 'k-bad',
        customer: 'Expired Co',
        tier: 'pro',
        issuedAt: '2026-01-01',
        updatesUntil: '2027-01-01',
      },
      pair.privateKey,
    );
    scanner.licenseKey = expiredToken;
    const expiredStatus = await scanner.whenLicenseReady();
    expect(expiredStatus.state).to.equal('expired');
    expect(expiredStatus.valid).to.be.false;
    expect(expiredStatus.expiredForBuild).to.be.true;
    expect(scanner.licenseTier).to.equal('community');
  });
});
