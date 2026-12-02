// SPDX-License-Identifier: AGPL-3.0
import {
  generateLicenseKeyPair,
  signLicensePayload,
} from '../../sdk/license-token.js';
import { LicenseManager } from '../../sdk/license.js';

/**
 * Configure a silent, ephemeral Ed25519 test keypair and activate a valid commercial
 * licence on the given LicenseManager class (defaults to the SDK's LicenseManager).
 *
 * Returns `{ token, tier, pair, restore }` — always call `restore()` in `finally` / `afterEach`.
 *
 * @param {object} [options]
 * @param {'indie' | 'pro' | 'enterprise'} [options.tier='pro']
 * @param {typeof LicenseManager} [options.managerClass=LicenseManager]
 * @param {string} [options.buildDate='2026-12-15T00:00:00.000Z']
 * @param {string} [options.updatesUntil='2027-12-15']
 */
export async function enableTestCommercialLicense({
  tier = 'pro',
  managerClass = LicenseManager,
  buildDate = '2026-12-15T00:00:00.000Z',
  updatesUntil = '2027-12-15',
} = {}) {
  const keyId = `k-test-${tier}`;
  const pair = await generateLicenseKeyPair();
  managerClass.configure({
    publicKeys: { [keyId]: pair.publicKeyBase64Url },
    buildDate,
    silent: true,
  });

  const { token } = await signLicensePayload(
    {
      keyId,
      customer: `Test ${tier}`,
      tier,
      issuedAt: '2026-12-01',
      updatesUntil,
    },
    pair.privateKey,
  );

  await managerClass.setLicenseKey(token);

  return {
    token,
    tier,
    pair,
    restore() {
      managerClass.reset();
    },
  };
}
