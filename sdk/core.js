// SPDX-License-Identifier: AGPL-3.0
/**
 * Copio Headless Core Domain & Storage (CPO-035, CPO-037, CPO-045, CPO-061)
 * 
 * Hexagonal Core: Pure JS domain use cases, models, and driven ports.
 * Zero DOM, zero Lit, zero browser UI globals.
 * 
 * Outbound driven ports (StoragePort, PdfPort, OcrPort, SyncPort) are decoupled
 * via pluggable service adapters, keeping core strictly under 80KB.
 */
import { DocRepository, docRepository } from '../js/services/doc-repository.js';
import {
  StoragePort,
  MemoryStorageAdapter,
  IndexedDbStorageAdapter,
  createDefaultAdapter,
} from '../js/adapters/storage/index.js';
import {
  randomId,
  fileToBase64,
  thresholdSrc,
  rotateSrc,
  getCroppedSrc,
  extractExif,
  applyEdits,
  normalizeEdits,
  renderEditsToCanvas,
  applySauvolaToImageData,
} from '../js/utils/utils.js';
import { setAssetBase, getAssetBase } from '../js/utils/module-loader.js';
import { VERSION } from './version.js';
import { COPIO_EVENTS } from './events.js';
import {
  LicenseManager,
  normalizeFeatureName,
  createCommercialLicenseError,
} from './license.js';
import {
  MigrationRunner,
  CURRENT_SCHEMA_VERSION,
  DEFAULT_MIGRATIONS,
} from '../js/services/migration-runner.js';
import { NullOcrAdapter } from '../js/adapters/ocr/null-ocr-adapter.js';
import { NullPdfAdapter } from '../js/adapters/pdf/null-pdf-adapter.js';
import {
  EdgeDetectorPort,
  DEFAULT_FALLBACK_QUAD,
  cloneQuad,
  quadToCropRect,
} from '../js/adapters/edge/edge-detector-port.js';
import { NullEdgeDetectorAdapter } from '../js/adapters/edge/null-edge-detector-adapter.js';
import {
  ImageProcessorPort,
  Canvas2DAdapter,
  NullImageProcessorAdapter,
} from '../js/adapters/image/index.js';
import {
  Document,
  Page,
  ScanSession,
  normalizeEditStack,
  normalizeQuad,
  cropRectToQuad,
  hasActiveEdits,
  rotateCrop,
  cropRotatedToOriginal,
  cropOriginalToRotated,
  rotateQuad,
  quadRotatedToOriginal,
  quadOriginalToRotated,
} from './models.js';

/** @typedef {import('../js/adapters/edge/edge-detector-port.js').EdgePoint} EdgePoint */
/** @typedef {import('../js/adapters/edge/edge-detector-port.js').EdgeQuad} EdgeQuad */

export const DEFAULT_FEATURES = ['crop', 'rotate', 'filter', 'ocr', 'export', 'sync'];
export const DEFAULT_EXPORT_FORMATS = ['pdf', 'zip', 'png', 'jpg'];
export const DEFAULT_OCR_LANGUAGES = ['eng'];

const registeredServices = {};

/**
 * Register a pluggable service adapter for headless ports (export, ocr, sync, pdf).
 * @param {string} name 
 * @param {any} service 
 */
export function registerService(name, service) {
  if (!name || !service) return;
  registeredServices[name] = service;
  if (typeof globalThis !== 'undefined') {
    globalThis.__copio_services__ = globalThis.__copio_services__ || {};
    globalThis.__copio_services__[name] = service;
  }
}

/**
 * Retrieve a registered service adapter.
 * @param {string} name 
 * @returns {any}
 */
export function getRegisteredService(name) {
  if (registeredServices[name]) return registeredServices[name];
  if (typeof globalThis !== 'undefined' && globalThis.__copio_services__?.[name]) {
    return globalThis.__copio_services__[name];
  }
  return null;
}

/**
 * Normalizes features input (space/comma separated string or array) into a Set.
 * @param {string|string[]|Set<string>} features 
 * @returns {Set<string>}
 */
function normalizeFeatures(features) {
  if (!features) return new Set(DEFAULT_FEATURES);
  if (features instanceof Set) return new Set(features);
  if (Array.isArray(features)) {
    return new Set(features.map((f) => String(f).trim().toLowerCase()).filter(Boolean));
  }
  if (typeof features === 'string') {
    return new Set(
      features
        .split(/[\s,]+/)
        .map((f) => f.trim().toLowerCase())
        .filter(Boolean),
    );
  }
  return new Set(DEFAULT_FEATURES);
}

/**
 * Normalizes array or comma-separated string list.
 * @param {string|string[]} val 
 * @param {string[]} defaultVal 
 * @returns {string[]}
 */
function normalizeList(val, defaultVal) {
  if (!val) return [...defaultVal];
  if (Array.isArray(val)) return val.map((v) => String(v).trim().toLowerCase()).filter(Boolean);
  if (typeof val === 'string') {
    return val
      .split(/[\s,]+/)
      .map((v) => v.trim().toLowerCase())
      .filter(Boolean);
  }
  return [...defaultVal];
}

/**
 * Headless Copio Engine driving port.
 */
export class CopioEngine extends EventTarget {
  #features = new Set(DEFAULT_FEATURES);
  #exportFormats = [...DEFAULT_EXPORT_FORMATS];
  #ocrLanguages = [...DEFAULT_OCR_LANGUAGES];
  #maxPages = 0;
  /** @type {LicenseManager} */
  #licenseManager;
  #storage = null;
  #repository = null;
  #services = {};
  #ocr = true;
  #pdf = true;
  #imageProcessor = null;
  #undoStack = new Map();
  #redoStack = new Map();
  #migrations = [...DEFAULT_MIGRATIONS];
  #targetSchemaVersion = CURRENT_SCHEMA_VERSION;
  #relayUrl = '';
  #signalingUrl = '';
  #iceServers = null;
  #iceTransportPolicy = 'all';
  #initPromise = null;

  /**
   * @param {Object} [options]
   * @param {StoragePort} [options.storage] - Persistence adapter implementing StoragePort
   * @param {DocRepository} [options.repository] - Headless document repository instance
   * @param {Object} [options.services] - Custom driven adapters ({ export, ocr, sync, pdf, imageProcessor })
   * @param {ImageProcessorPort} [options.imageProcessor] - Image transform adapter
   * @param {string|string[]} [options.features] - Enabled feature set ('crop rotate filter ocr export sync')
   * @param {string|string[]} [options.exportFormats] - Supported export formats ('pdf', 'zip', 'png', 'jpg')
   * @param {string|string[]} [options.ocrLanguages] - Configured OCR languages ('eng', 'deu', etc.)
   * @param {number} [options.maxPages=0] - Maximum allowed pages (0 = unlimited)
   * @param {string} [options.assetBase] - Base URL for lazy-loaded assets and workers
   * @param {string} [options.licenseKey] - SDK commercial license key
   * @param {boolean} [options.ocr=true] - Whether OCR module is enabled (developer opt-in CPO-042)
   * @param {boolean} [options.pdf=true] - Whether PDF module is enabled (developer opt-in CPO-042)
   * @param {import('../js/services/migration-runner.js').MigrationDefinition[]} [options.migrations] - Custom or additional migrations (CPO-013)
   * @param {number} [options.schemaVersion] - Target schema version (CPO-013)
   * @param {string} [options.relayUrl] - Self-hosted or custom Copio Relay base URL (CPO-092)
   * @param {string} [options.signalingUrl] - Custom WebRTC signaling server URL (CPO-092)
   * @param {Array<RTCIceServer>} [options.iceServers] - Custom STUN/TURN ICE servers (CPO-092)
   * @param {'all'|'relay'} [options.iceTransportPolicy] - ICE candidate transport policy (CPO-092)
   */
  constructor(options = {}) {
    super();
    this.#storage = options.storage || createDefaultAdapter(/** @type {any} */ (options));
    this.#repository = options.repository || new DocRepository(this.#storage);

    if (options.migrations) {
      this.#migrations = [...options.migrations];
    }
    if (options.schemaVersion !== undefined) {
      this.#targetSchemaVersion = options.schemaVersion;
    }

    if (options.services) {
      this.#services = { ...options.services };
    }
    if (options.imageProcessor) {
      this.#imageProcessor = options.imageProcessor;
      this.#services.imageProcessor = options.imageProcessor;
    } else if (this.getService('imageProcessor')) {
      this.#imageProcessor = this.getService('imageProcessor');
    } else if (typeof document !== 'undefined') {
      this.#imageProcessor = new Canvas2DAdapter();
    } else {
      this.#imageProcessor = new NullImageProcessorAdapter();
    }
    if (options.features !== undefined) {
      this.setFeatures(options.features);
    }
    if (options.exportFormats !== undefined) {
      this.#exportFormats = normalizeList(options.exportFormats, DEFAULT_EXPORT_FORMATS);
    }
    if (options.ocrLanguages !== undefined) {
      this.#ocrLanguages = normalizeList(options.ocrLanguages, DEFAULT_OCR_LANGUAGES);
    }
    if (options.maxPages !== undefined) {
      this.#maxPages = Math.max(0, Number(options.maxPages) || 0);
    }
    if (options.assetBase !== undefined) {
      setAssetBase(options.assetBase);
    }
    this.#licenseManager = new LicenseManager(options.licenseKey, { inheritGlobal: true });
    if (options.ocr !== undefined) {
      this.ocr = Boolean(options.ocr);
    } else if (options.features !== undefined && !this.hasFeature('ocr')) {
      this.ocr = false;
    }
    if (options.pdf !== undefined) {
      this.pdf = Boolean(options.pdf);
    } else if (options.exportFormats !== undefined && !this.#exportFormats.includes('pdf')) {
      this.pdf = false;
    }
    if (options.relayUrl !== undefined) {
      this.#relayUrl = String(options.relayUrl || '');
    }
    if (options.signalingUrl !== undefined) {
      this.#signalingUrl = String(options.signalingUrl || '');
    }
    if (options.iceServers !== undefined) {
      this.#iceServers = Array.isArray(options.iceServers) ? options.iceServers : null;
    }
    if (options.iceTransportPolicy !== undefined) {
      this.#iceTransportPolicy = options.iceTransportPolicy || 'all';
    }
  }

  /**
   * Initializes the underlying storage adapter and executes any pending schema migrations (CPO-013).
   * @returns {Promise<{ kind: string, persistent: boolean, migration: any }>}
   */
  async init() {
    if (this.#initPromise) {
      return this.#initPromise;
    }
    this.#initPromise = (async () => {
      try {
        const storageResult = await this.#storage.init();
        const migrationResult = await this.#runMigrations();
        return {
          ...storageResult,
          migration: migrationResult,
        };
      } catch (err) {
        this.#initPromise = null;
        throw err;
      }
    })();
    return this.#initPromise;
  }

  async #runMigrations() {
    const onEvent = (detail) => {
      const eventDetail = {
        ...detail,
        engine: this,
      };
      this.dispatchEvent(new CustomEvent(COPIO_EVENTS.MIGRATION, { detail: eventDetail }));
      if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
        window.dispatchEvent(new CustomEvent(COPIO_EVENTS.MIGRATION, { detail: eventDetail }));
      }
    };

    return MigrationRunner.run({
      storage: this.#storage,
      migrations: this.#migrations,
      targetVersion: this.#targetSchemaVersion,
      onEvent,
    });
  }

  async #ensureReady() {
    if (!this.#initPromise) {
      await this.init();
    } else {
      await this.#initPromise;
    }
  }

  /**
   * Retrieves the current schema version from storage (CPO-013).
   * @returns {Promise<number|null>}
   */
  async getSchemaVersion() {
    return this.#storage.getSchemaVersion();
  }

  // --- Configuration & Feature Gating API (CPO-035) ---

  /**
   * Register or override an adapter service for this engine instance.
   * @param {string} name 
   * @param {any} service 
   */
  setService(name, service) {
    this.#services[name] = service;
  }

  /**
   * Retrieve an adapter service instance.
   * @param {string} name 
   * @returns {any}
   */
  getService(name) {
    return this.#services[name] || getRegisteredService(name);
  }

  /**
   * Check if a specific feature is configured (enabled in developer config).
   * Use `isEnabled(feature)` to check both developer config and licence tier.
   * @param {string} featureName
   * @returns {boolean}
   */
  hasFeature(featureName) {
    if (!featureName) return false;
    return this.#features.has(String(featureName).trim().toLowerCase());
  }

  /**
   * Check whether a canonical feature is permitted by developer configuration
   * (`features`, `ocr`, `pdf`, `exportFormats`).
   * @param {string} canonical
   * @returns {boolean}
   */
  #isFeatureConfigured(canonical) {
    switch (canonical) {
      case 'ocr':
        return this.#ocr && this.hasFeature('ocr');
      case 'filter':
        return this.hasFeature('filter') || this.hasFeature('bw');
      case 'sync':
        return this.hasFeature('sync');
      case 'zip':
        return this.hasFeature('export') && this.#exportFormats.includes('zip');
      case 'pdf':
      case 'pdf-multipage':
        return this.hasFeature('export') && this.#pdf && this.#exportFormats.includes('pdf');
      case 'pdf-searchable':
        return (
          this.hasFeature('export') &&
          this.#pdf &&
          this.#exportFormats.includes('pdf') &&
          this.#ocr &&
          this.hasFeature('ocr')
        );
      case 'pdf-import':
        return this.#pdf;
      case 'theming':
      case 'handoff':
      case 'edge-detection':
        return true;
      default:
        return this.hasFeature(canonical);
    }
  }

  /**
   * Central feature gate combining developer configuration (`features`, `ocr`, `pdf`,
   * `exportFormats`) AND effective licence tier (CPO-054).
   *
   * Returns `true` only when the feature is both configured AND licensed for the active tier.
   *
   * @param {string} featureName
   * @returns {boolean}
   */
  isEnabled(featureName) {
    if (!featureName) return false;
    const canonical = normalizeFeatureName(featureName);
    return this.#isFeatureConfigured(canonical) && this.#licenseManager.isFeatureLicensed(canonical);
  }

  /**
   * Check whether a feature is permitted by the current effective licence tier,
   * independent of developer configuration.
   * @param {string} featureName
   * @returns {boolean}
   */
  isFeatureLicensed(featureName) {
    if (!featureName) return false;
    return this.#licenseManager.isFeatureLicensed(featureName);
  }

  /**
   * Explain why a feature is currently unavailable:
   * - `'disabled'` if disabled by developer configuration (`features`, `ocr`, `pdf`, `exportFormats`)
   * - `'commercial'` if enabled in config but requires a Copio Commercial licence
   * - `null` if the feature is enabled and licensed
   *
   * @param {string} featureName
   * @returns {'disabled' | 'commercial' | null}
   */
  getFeatureGateReason(featureName) {
    if (!featureName) return 'disabled';
    const canonical = normalizeFeatureName(featureName);
    if (!this.#isFeatureConfigured(canonical)) return 'disabled';
    if (!this.#licenseManager.isFeatureLicensed(canonical)) return 'commercial';
    return null;
  }

  /**
   * Assert that a feature is enabled by both config and licence before invoking
   * adapters or lazy-loading heavy libraries.
   * @param {string} featureName
   */
  #assertFeatureEnabled(featureName) {
    const canonical = normalizeFeatureName(featureName);
    const reason = this.getFeatureGateReason(canonical);
    if (reason === 'disabled') {
      const err = new Error(`Feature "${canonical}" is disabled`);
      Object.assign(err, { code: 'FEATURE_DISABLED', feature: canonical });
      throw err;
    }
    if (reason === 'commercial') {
      throw createCommercialLicenseError(canonical, this.#licenseManager.getUpgradeUrl());
    }
  }

  /**
   * Returns list of currently enabled features.
   * @returns {string[]}
   */
  get features() {
    return Array.from(this.#features);
  }

  /**
   * Set enabled features.
   * @param {string|string[]|Set<string>} features
   */
  setFeatures(features) {
    this.#features = normalizeFeatures(features);
    if (!this.hasFeature('ocr')) {
      this.#ocr = false;
      this.setService('ocr', new NullOcrAdapter());
    } else {
      this.#ocr = true;
      if (this.getService('ocr') instanceof NullOcrAdapter) {
        this.setService('ocr', getRegisteredService('ocr'));
      }
    }
  }

  /**
   * Enable a specific feature.
   * @param {string} featureName
   */
  enableFeature(featureName) {
    if (featureName) {
      const name = String(featureName).trim().toLowerCase();
      this.#features.add(name);
      if (name === 'ocr') {
        this.#ocr = true;
        if (this.getService('ocr') instanceof NullOcrAdapter) {
          this.setService('ocr', getRegisteredService('ocr'));
        }
      }
    }
  }

  /**
   * Disable a specific feature.
   * @param {string} featureName
   */
  disableFeature(featureName) {
    if (featureName) {
      const name = String(featureName).trim().toLowerCase();
      this.#features.delete(name);
      if (name === 'ocr') {
        this.#ocr = false;
        this.setService('ocr', new NullOcrAdapter());
      }
    }
  }

  /**
   * Developer opt-in status for OCR heavy module (CPO-042).
   * @type {boolean}
   */
  get ocr() {
    return this.#ocr && this.hasFeature('ocr');
  }

  set ocr(enabled) {
    this.#ocr = Boolean(enabled);
    if (this.#ocr) {
      this.enableFeature('ocr');
      if (this.getService('ocr') instanceof NullOcrAdapter) {
        this.setService('ocr', getRegisteredService('ocr'));
      }
    } else {
      this.disableFeature('ocr');
      this.setService('ocr', new NullOcrAdapter());
    }
  }

  /**
   * Developer opt-in status for PDF heavy module (CPO-042).
   * @type {boolean}
   */
  get pdf() {
    return this.#pdf && this.#exportFormats.includes('pdf');
  }

  set pdf(enabled) {
    this.#pdf = Boolean(enabled);
    if (this.#pdf) {
      if (!this.#exportFormats.includes('pdf')) {
        this.#exportFormats.push('pdf');
      }
      if (this.getService('pdf') instanceof NullPdfAdapter) {
        this.setService('pdf', getRegisteredService('pdf'));
      }
    } else {
      this.#exportFormats = this.#exportFormats.filter((f) => f !== 'pdf');
      this.setService('pdf', new NullPdfAdapter());
    }
  }

  /**
   * Get supported export formats.
   * @returns {string[]}
   */
  get exportFormats() {
    return [...this.#exportFormats];
  }

  /**
   * Set supported export formats.
   * @param {string|string[]} formats
   */
  set exportFormats(formats) {
    this.#exportFormats = normalizeList(formats, DEFAULT_EXPORT_FORMATS);
    if (!this.#exportFormats.includes('pdf')) {
      this.#pdf = false;
      this.setService('pdf', new NullPdfAdapter());
    } else {
      this.#pdf = true;
      if (this.getService('pdf') instanceof NullPdfAdapter) {
        this.setService('pdf', getRegisteredService('pdf'));
      }
    }
  }

  /**
   * Get configured OCR languages.
   * @returns {string[]}
   */
  get ocrLanguages() {
    return [...this.#ocrLanguages];
  }

  /**
   * Set configured OCR languages.
   * @param {string|string[]} langs
   */
  set ocrLanguages(langs) {
    this.#ocrLanguages = normalizeList(langs, DEFAULT_OCR_LANGUAGES);
  }

  /**
   * Maximum page limit (0 = unlimited).
   * @returns {number}
   */
  get maxPages() {
    return this.#maxPages;
  }

  /**
   * Set maximum page limit.
   * @param {number} limit
   */
  set maxPages(limit) {
    this.#maxPages = Math.max(0, Number(limit) || 0);
  }

  /**
   * Get asset base path.
   * @returns {string}
   */
  get assetBase() {
    return getAssetBase();
  }

  /**
   * Set asset base path for lazy worker/WASM loading.
   * @param {string} base
   */
  set assetBase(base) {
    setAssetBase(base);
  }

  /**
   * Effective licence key (instance key if set, otherwise global LicenseManager key).
   * @returns {string}
   */
  get licenseKey() {
    return this.#licenseManager.getLicenseKey();
  }

  /**
   * Set (or clear) the per-instance licence key and trigger offline Ed25519 verification.
   * Never throws; invalid or expired keys degrade safely to Community mode.
   * @param {string | null | undefined} key
   */
  set licenseKey(key) {
    this.#licenseManager.setLicenseKey(key);
  }

  /**
   * Underlying per-instance LicenseManager (inherits global key when unset).
   * @returns {LicenseManager}
   */
  get licenseManager() {
    return this.#licenseManager;
  }

  /**
   * Current offline licence verification status snapshot.
   * @returns {import('./license.js').LicenseStatus}
   */
  get licenseStatus() {
    return this.#licenseManager.getStatus();
  }

  /**
   * Effective licence tier (`'community' | 'indie' | 'pro' | 'enterprise'`).
   * @returns {import('./license.js').EffectiveLicenseTier}
   */
  get licenseTier() {
    return this.#licenseManager.getTier();
  }

  /**
   * Resolves once any in-flight offline licence verification completes. Never rejects.
   * @returns {Promise<import('./license.js').LicenseStatus>}
   */
  whenLicenseReady() {
    return this.#licenseManager.whenReady();
  }

  get relayUrl() {
    return this.#relayUrl;
  }

  set relayUrl(url) {
    this.#relayUrl = String(url || '');
  }

  get signalingUrl() {
    return this.#signalingUrl;
  }

  set signalingUrl(url) {
    this.#signalingUrl = String(url || '');
  }

  get iceServers() {
    return this.#iceServers;
  }

  set iceServers(servers) {
    this.#iceServers = Array.isArray(servers) ? servers : null;
  }

  get iceTransportPolicy() {
    return this.#iceTransportPolicy;
  }

  set iceTransportPolicy(policy) {
    this.#iceTransportPolicy = policy || 'all';
  }

  /**
   * Configured EdgeDetectorPort instance.
   * @returns {EdgeDetectorPort}
   */
  get edgeDetector() {
    return this.getService('edge') || getRegisteredService('edge') || new NullEdgeDetectorAdapter();
  }

  /**
   * Detect document boundaries in an image or video frame.
   * @param {any} image
   * @param {import('../js/adapters/edge/edge-detector-port.js').EdgeDetectOptions} [options]
   * @returns {Promise<import('../js/adapters/edge/edge-detector-port.js').EdgeDetectionResult|null>}
   */
  async detectEdges(image, options = {}) {
    const detector = this.edgeDetector;
    if (!detector || typeof detector.detect !== 'function') return null;
    return detector.detect(image, options);
  }

  /**
   * Underlying StoragePort adapter.
   * @returns {StoragePort}
   */
  get storage() {
    return this.#storage;
  }

  /**
   * Switch the underlying storage adapter.
   * @param {StoragePort} newStorage
   */
  setStorage(newStorage) {
    if (!newStorage) return;
    this.#storage = newStorage;
    this.#repository = new DocRepository(this.#storage);
  }

  #pushUndo(docId, action) {
    if (!this.#undoStack.has(docId)) {
      this.#undoStack.set(docId, []);
    }
    const stack = this.#undoStack.get(docId);
    stack.push(action);
    if (stack.length > 50) stack.shift();
    if (this.#redoStack.has(docId)) {
      this.#redoStack.get(docId).length = 0;
    }
  }

  /**
   * Current ImageProcessorPort adapter.
   * @type {ImageProcessorPort}
   */
  get imageProcessor() {
    return this.#imageProcessor;
  }

  setImageProcessor(processor) {
    if (!processor) return;
    this.#imageProcessor = processor;
    this.setService('imageProcessor', processor);
  }

  /**
   * Renders edits against an image source using the configured ImageProcessorPort.
   * @param {string} src
   * @param {Object} edits
   * @returns {Promise<string>}
   */
  async renderEdits(src, edits) {
    if (!src) return '';
    const norm = normalizeEditStack(edits);
    if (this.#imageProcessor) {
      return this.#imageProcessor.renderEdits(src, norm);
    }
    return applyEdits(src, norm);
  }

  /**
   * Underlying document repository.
   * @returns {DocRepository}
   */
  get docs() {
    return this.#repository;
  }

  // --- Document Repository Delegation ---

  async listDocuments() {
    await this.#ensureReady();
    return this.#repository.listDocs();
  }

  async getDocument(id) {
    await this.#ensureReady();
    return this.#repository.getDoc(id);
  }

  async createDocument(name, pages) {
    await this.#ensureReady();
    return this.#repository.createDoc(name, pages);
  }

  async deleteDocument(id, options = {}) {
    await this.#ensureReady();
    return this.#repository.deleteDoc(id, options);
  }

  async undoDeleteDocument(id) {
    await this.#ensureReady();
    return this.#repository.undoDeleteDoc(id);
  }

  async renameDocument(id, name) {
    await this.#ensureReady();
    return this.#repository.renameDoc(id, name);
  }

  async addPages(id, pages) {
    await this.#ensureReady();
    return this.#repository.addPages(id, pages);
  }

  async deletePage(id, pageId, options = {}) {
    await this.#ensureReady();
    this.#pushUndo(id, { type: 'delete', pageId });
    return this.#repository.deletePage(id, pageId, options);
  }

  async undoDeletePage(id, pageId) {
    await this.#ensureReady();
    return this.#repository.undoDeletePage(id, pageId);
  }

  async updatePage(id, pageId, updates) {
    await this.#ensureReady();
    return this.#repository.updatePage(id, pageId, updates);
  }

  async reorderPages(id, pageIds) {
    const doc = await this.getDocument(id);
    const priorOrder = doc?.pages ? doc.pages.map((p) => p.id) : [];
    this.#pushUndo(id, { type: 'reorder', priorOrder, newOrder: [...pageIds] });
    return this.#repository.reorderPages(id, pageIds);
  }

  async #resolveDocId(docId) {
    if (docId) return docId;
    const docs = await this.listDocuments();
    return docs.length > 0 ? docs[0].id : null;
  }

  /**
   * Applies non-destructive edits to a document page (CPO-011, CPO-045).
   * Generates derived src via ImageProcessorPort while keeping originalSrc intact.
   * 
   * @param {string} docId
   * @param {string} pageId
   * @param {Object} edits
   * @returns {Promise<Object>}
   */
  async applyEdit(docId, pageId, edits) {
    if (edits && edits.filter && edits.filter !== 'none' && edits.filter !== 'original') {
      this.#assertFeatureEnabled('filter');
    }

    const targetDocId = await this.#resolveDocId(docId);
    const doc = targetDocId ? await this.getDocument(targetDocId) : null;
    if (!doc || !doc.pages) {
      throw new Error(`Document with ID "${targetDocId || docId}" not found`);
    }
    const page = doc.pages.find((p) => p.id === pageId);
    if (!page) {
      throw new Error(`Page with ID "${pageId}" not found in document "${targetDocId}"`);
    }

    const priorEdits = normalizeEditStack(page.edits || { crop: null, quad: null, rotate: 0, filter: 'none' });
    const priorSrc = page.src;
    const mergedEdits = normalizeEditStack({ ...priorEdits, ...edits });
    const originalSrc = page.originalSrc || page.src;

    let derivedSrc = originalSrc;
    if (this.#imageProcessor) {
      derivedSrc = await this.#imageProcessor.renderEdits(originalSrc, mergedEdits);
    }

    const geometryChanged =
      priorEdits.rotate !== mergedEdits.rotate ||
      JSON.stringify(priorEdits.crop) !== JSON.stringify(mergedEdits.crop) ||
      JSON.stringify(priorEdits.quad) !== JSON.stringify(mergedEdits.quad);

    const pageUpdates = {
      originalSrc,
      src: derivedSrc,
      edits: mergedEdits,
      ...(geometryChanged
        ? { ocrText: null, ocrConfidence: null, ocrWords: null, ocrWidth: null, ocrHeight: null }
        : {}),
    };

    await this.updatePage(targetDocId, pageId, pageUpdates);

    this.#pushUndo(targetDocId, {
      type: 'edit',
      pageId,
      priorEdits,
      priorSrc,
      newEdits: mergedEdits,
      newSrc: derivedSrc,
    });

    return {
      ...page,
      ...pageUpdates,
    };
  }

  /**
   * Reverts the most recent operation on a document (CPO-016, CPO-045).
   * @param {string} docId
   * @returns {Promise<Object|null>}
   */
  async undo(docId) {
    const targetDocId = await this.#resolveDocId(docId);
    const stack = targetDocId ? this.#undoStack.get(targetDocId) : null;
    if (!stack || stack.length === 0) return null;
    const action = stack.pop();

    if (!this.#redoStack.has(targetDocId)) {
      this.#redoStack.set(targetDocId, []);
    }
    this.#redoStack.get(targetDocId).push(action);

    if (action.type === 'edit') {
      await this.updatePage(targetDocId, action.pageId, {
        edits: action.priorEdits,
        src: action.priorSrc,
      });
      return { type: 'edit', pageId: action.pageId, restoredEdits: action.priorEdits };
    } else if (action.type === 'delete') {
      await this.undoDeletePage(targetDocId, action.pageId);
      return { type: 'delete', pageId: action.pageId };
    } else if (action.type === 'reorder') {
      await this.#repository.reorderPages(targetDocId, action.priorOrder);
      return { type: 'reorder', priorOrder: action.priorOrder };
    }
    return action;
  }

  /**
   * Re-applies the most recently reverted operation on a document (CPO-045).
   * @param {string} docId
   * @returns {Promise<Object|null>}
   */
  async redo(docId) {
    const targetDocId = await this.#resolveDocId(docId);
    const stack = targetDocId ? this.#redoStack.get(targetDocId) : null;
    if (!stack || stack.length === 0) return null;
    const action = stack.pop();

    if (!this.#undoStack.has(targetDocId)) {
      this.#undoStack.set(targetDocId, []);
    }
    this.#undoStack.get(targetDocId).push(action);

    if (action.type === 'edit') {
      await this.updatePage(targetDocId, action.pageId, {
        edits: action.newEdits,
        src: action.newSrc,
      });
      return { type: 'edit', pageId: action.pageId, appliedEdits: action.newEdits };
    } else if (action.type === 'delete') {
      await this.deletePage(targetDocId, action.pageId);
      return { type: 'delete', pageId: action.pageId };
    } else if (action.type === 'reorder') {
      await this.reorderPages(targetDocId, action.newOrder);
      return { type: 'reorder', newOrder: action.newOrder };
    }
    return action;
  }

  subscribe(callback) {
    return this.#repository.subscribe(callback);
  }

  // --- Public Domain Methods & Use Cases (CPO-037) ---

  /**
   * Ingest and process an array of File or Blob objects, converting them to document pages.
   * Handles images (with EXIF extraction) and PDF files (rendering pages to data URLs).
   * 
   * @param {FileList|File[]|Blob[]} files
   * @param {string} [docId] - Target document ID (if omitted, attaches to latest or creates new doc)
   * @param {Object} [options] - Ingest options (e.g. prefilledQuad, autoCrop)
   * @returns {Promise<Array<Object>>} Added page entities
   */
  async addFiles(files, docId = null, options = {}) {
    if (!files || files.length === 0) return [];
    const fileList = Array.from(files);

    const newPages = [];

    for (const file of fileList) {
      if (file.type === 'application/pdf') {
        this.#assertFeatureEnabled('pdf-import');
        const pdfService = this.getService('pdf');
        if (pdfService && typeof pdfService.renderPdfPagesToDataUrls === 'function') {
          const rendered = await pdfService.renderPdfPagesToDataUrls(file);
          for (const dataUrl of rendered) {
            newPages.push({
              id: randomId(),
              src: dataUrl,
              originalSrc: dataUrl,
              edits: { crop: null, rotation: 0, filter: 'none' },
              type: 'image',
              name: /** @type {any} */ (file).name || 'PDF Page',
            });
          }
        } else {
          console.warn('PDF import service (PdfPort) not registered. Skipping PDF file.');
        }
      } else if (file.type && file.type.startsWith('image/')) {
        const base64 = await fileToBase64(file);
        let orientation = null;
        try {
          orientation = await extractExif(file);
        } catch {}

        let initialEdits = { crop: null, rotation: 0, filter: 'none' };
        if (options.prefilledQuad) {
          initialEdits.quad = cloneQuad(options.prefilledQuad);
          initialEdits.crop = quadToCropRect(options.prefilledQuad);
        } else if (options.autoCrop) {
          try {
            const edgeService = this.getService('edge');
            if (edgeService && typeof edgeService.detect === 'function') {
              const res = await edgeService.detect(base64);
              if (res && res.quad && res.confidence >= 0.45 && !res.isFallback) {
                initialEdits.quad = cloneQuad(res.quad);
                initialEdits.crop = quadToCropRect(res.quad);
              }
            }
          } catch {}
        }

        const normalizedInitialEdits = normalizeEditStack(initialEdits);
        let initialSrc = base64;
        if ((normalizedInitialEdits.quad || normalizedInitialEdits.crop) && this.#imageProcessor) {
          initialSrc = await this.#imageProcessor.renderEdits(base64, normalizedInitialEdits);
        }

        newPages.push({
          id: randomId(),
          src: initialSrc,
          originalSrc: base64,
          edits: normalizedInitialEdits,
          type: 'image',
          name: /** @type {any} */ (file).name || 'Captured Image',
          orientation,
        });
      }
    }

    if (newPages.length === 0) return [];

    await this.init();

    let targetDocId = docId;
    if (!targetDocId) {
      const docs = await this.listDocuments();
      if (docs.length > 0) {
        targetDocId = docs[0].id;
      } else {
        const created = await this.createDocument('Scanned Document', []);
        targetDocId = created.id;
      }
    } else {
      const existing = await this.getDocument(targetDocId);
      if (!existing) {
        await this.#repository.saveDoc(targetDocId, { name: 'Scanned Document', pages: [] });
      }
    }

    // Check maxPages if configured
    if (this.#maxPages > 0) {
      const existing = (await this.getDocument(targetDocId))?.pages || [];
      const remainingSlots = Math.max(0, this.#maxPages - existing.length);
      if (remainingSlots <= 0) {
        throw new Error(`Maximum page limit (${this.#maxPages}) reached`);
      }
      newPages.splice(remainingSlots);
    }

    await this.addPages(targetDocId, newPages);
    return newPages;
  }

  /**
   * Get all pages for a document.
   * @param {string} [docId]
   * @returns {Promise<Array<Object>>}
   */
  async getPages(docId = null) {
    let targetDocId = docId;
    if (!targetDocId) {
      const docs = await this.listDocuments();
      if (docs.length === 0) return [];
      targetDocId = docs[0].id;
    }
    const doc = await this.getDocument(targetDocId);
    return doc?.pages || [];
  }

  /**
   * Clear all pages from a document.
   * @param {string} [docId]
   * @returns {Promise<void>}
   */
  async clear(docId = null) {
    let targetDocId = docId;
    if (!targetDocId) {
      const docs = await this.listDocuments();
      if (docs.length === 0) return;
      targetDocId = docs[0].id;
    }
    const doc = await this.getDocument(targetDocId);
    if (!doc || !doc.pages) return;
    for (const p of doc.pages) {
      await this.deletePage(targetDocId, p.id);
    }
  }

  /**
   * Resolve pages and document name from either doc ID, array of pages, or latest doc.
   */
  async #resolveDocAndPages(docIdOrPages) {
    if (Array.isArray(docIdOrPages)) {
      return { docName: 'document', pages: docIdOrPages, docId: null };
    }
    if (typeof docIdOrPages === 'string') {
      const doc = await this.getDocument(docIdOrPages);
      return {
        docName: doc?.name || 'document',
        pages: doc?.pages || [],
        docId: docIdOrPages,
      };
    }
    const docs = await this.listDocuments();
    if (docs.length > 0) {
      const doc = await this.getDocument(docs[0].id);
      return {
        docName: doc?.name || 'document',
        pages: doc?.pages || [],
        docId: docs[0].id,
      };
    }
    return { docName: 'document', pages: [], docId: null };
  }

  /**
   * Export document pages as a PDF Blob.
   * Does NOT trigger automatic browser download unless options.download === true.
   * 
   * @param {string|Array<Object>} [docIdOrPages]
   * @param {Object} [options]
   * @param {boolean} [options.download=false] - Whether to trigger browser download
   * @param {boolean} [options.searchable=false] - Whether to generate searchable PDF with invisible OCR text layer
   * @param {Function} [options.onProgress] - Progress callback (done, total)
   * @returns {Promise<Blob>}
   */
  async exportPdf(docIdOrPages, options = {}) {
    if (!this.hasFeature('export')) {
      const err = new Error('Feature "export" is disabled');
      Object.assign(err, { code: 'FEATURE_DISABLED' });
      throw err;
    }
    if (!this.#pdf || !this.#exportFormats.includes('pdf')) {
      const err = new Error('Feature "pdf" is disabled');
      Object.assign(err, { code: 'FEATURE_DISABLED' });
      throw err;
    }
    if (options.searchable) {
      this.#assertFeatureEnabled('pdf-searchable');
    }

    const { docName, pages } = await this.#resolveDocAndPages(docIdOrPages);
    if (pages.length > 1) {
      this.#assertFeatureEnabled('pdf-multipage');
    }
    const exportService = this.getService('pdf') || this.getService('export');
    if (!exportService || typeof exportService.exportDocumentAsPdf !== 'function') {
      throw new Error('Export service (PdfPort) is not registered. Import @copio/sdk or register an exportService.');
    }

    return exportService.exportDocumentAsPdf(docName, pages, {
      download: false,
      showProgress: false,
      onOcrComplete: async () => {
        if (typeof docIdOrPages === 'string') {
          const doc = await this.#storage.getDoc(docIdOrPages);
          if (doc) {
            doc.pages = pages;
            await this.#storage.saveDoc(docIdOrPages, doc);
          }
        }
      },
      ...options,
    });
  }

  /**
   * Export document pages as a ZIP (or single image) Blob.
   * Does NOT trigger automatic browser download unless options.download === true.
   * 
   * @param {string|Array<Object>} [docIdOrPages]
   * @param {Object} [options]
   * @param {boolean} [options.download=false] - Whether to trigger browser download
   * @param {boolean} [options.searchable=false] - Whether to generate searchable PDF with invisible OCR text layer
   * @param {Function} [options.onProgress] - Progress callback (done, total)
   * @returns {Promise<Blob>}
   */
  async exportZip(docIdOrPages, options = {}) {
    if (!this.hasFeature('export')) {
      const err = new Error('Feature "export" is disabled');
      Object.assign(err, { code: 'FEATURE_DISABLED' });
      throw err;
    }
    this.#assertFeatureEnabled('zip');

    const { docName, pages } = await this.#resolveDocAndPages(docIdOrPages);
    const exportService = this.getService('export');
    if (!exportService || typeof exportService.exportDocumentAsImages !== 'function') {
      throw new Error('Export service is not registered. Import @copio/sdk or register an exportService.');
    }

    return exportService.exportDocumentAsImages(docName, pages, {
      download: false,
      showProgress: false,
      ...options,
    });
  }

  /**
   * Run optical character recognition on document pages.
   * 
   * @param {string|Array<Object>} [docIdOrPages]
   * @param {string} [pageId] - Optional specific page ID to recognize
   * @param {Object} [options]
   * @param {string} [options.lang] - OCR language (defaults to first configured language or 'eng')
   * @param {Function} [options.onPageProgress]
   * @returns {Promise<{ combinedText: string, text: string, pagesResults: Array<Object>, averageConfidence: number }>}
   */
  async runOcr(docIdOrPages, pageId = null, options = {}) {
    this.#assertFeatureEnabled('ocr');

    const { pages } = await this.#resolveDocAndPages(docIdOrPages);
    let targetPages = pages;
    if (pageId) {
      targetPages = pages.filter((p) => p.id === pageId);
    }

    const ocrService = this.getService('ocr');
    if (!ocrService || typeof ocrService.recognizeDocumentPages !== 'function') {
      throw new Error('OCR service (OcrPort) is not registered. Import @copio/sdk or register an ocrService.');
    }

    const lang = options.lang || this.#ocrLanguages[0] || 'eng';
    const result = await ocrService.recognizeDocumentPages(targetPages, {
      lang,
      ...options,
    });

    if (Array.isArray(result.pagesResults)) {
      for (const res of result.pagesResults) {
        const page = targetPages.find((p) => p.id === res.pageId) || targetPages[res.pageIndex];
        if (page) {
          page.ocrText = res.text;
          page.ocrConfidence = res.confidence;
          page.ocrWords = res.words;
        }
      }
      if (typeof docIdOrPages === 'string') {
        const doc = await this.#storage.getDoc(docIdOrPages);
        if (doc && Array.isArray(doc.pages)) {
          for (const res of result.pagesResults) {
            const page = doc.pages.find((p) => p.id === res.pageId) || doc.pages[res.pageIndex];
            if (page) {
              page.ocrText = res.text;
              page.ocrConfidence = res.confidence;
              page.ocrWords = res.words;
            }
          }
          await this.#storage.saveDoc(docIdOrPages, doc);
        }
      }
    }

    return {
      text: result.combinedText,
      ...result,
    };
  }

  /**
   * Initialize P2P synchronization session.
   * 
   * @param {Object} [options]
   * @param {Function} [options.onStateChange]
   * @returns {Promise<any>}
   */
  async sync(options = {}) {
    this.#assertFeatureEnabled('sync');

    const SyncManagerClass = this.getService('sync');
    if (!SyncManagerClass) {
      throw new Error('Sync service (SyncPort) is not registered. Import @copio/sdk or register a syncService.');
    }

    return new SyncManagerClass(this.#repository, options.onStateChange);
  }
}

export {
  DocRepository,
  docRepository,
  StoragePort,
  MemoryStorageAdapter,
  IndexedDbStorageAdapter,
  createDefaultAdapter,
  MigrationRunner,
  CURRENT_SCHEMA_VERSION,
  DEFAULT_MIGRATIONS,
  ImageProcessorPort,
  Canvas2DAdapter,
  NullImageProcessorAdapter,
  NullOcrAdapter,
  NullPdfAdapter,
  EdgeDetectorPort,
  DEFAULT_FALLBACK_QUAD,
  cloneQuad,
  quadToCropRect,
  NullEdgeDetectorAdapter,
  Document,
  Page,
  ScanSession,
  normalizeEditStack,
  normalizeQuad,
  cropRectToQuad,
  hasActiveEdits,
  rotateCrop,
  cropRotatedToOriginal,
  cropOriginalToRotated,
  rotateQuad,
  quadRotatedToOriginal,
  quadOriginalToRotated,
  randomId,
  fileToBase64,
  thresholdSrc,
  rotateSrc,
  getCroppedSrc,
  extractExif,
  applyEdits,
  normalizeEdits,
  renderEditsToCanvas,
  applySauvolaToImageData,
  VERSION,
  LicenseManager,
};
export { COPIO_EVENTS, dispatchCopioEvent } from './events.js';
