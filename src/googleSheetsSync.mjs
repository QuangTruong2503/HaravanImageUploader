import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  claimCdnBucketForShop,
  ensureShopBucket,
  extractCdnShopId,
  getShopHistoryFiles,
  getShopOriginKey,
  loadUploadHistoryStore,
  normalizeHaravanFilesUrl,
  saveUploadHistoryStore,
} from './haravanUploader.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_SCRIPT_PATH = path.resolve(__dirname, '..', 'google-apps-script', 'Code.gs');
const DEFAULT_TIMEOUT_MS = 25000;
const DEFAULT_PUSH_CHUNK_SIZE = 300;
const MAX_PENDING_ITEMS = 500;

function atomicWriteJson(filePath, data) {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const serialized = JSON.stringify(data, null, 2);
  const tmpPath = `${filePath}.tmp`;
  try {
    fs.writeFileSync(tmpPath, serialized, 'utf8');
    fs.renameSync(tmpPath, filePath);
  } catch {
    fs.writeFileSync(filePath, serialized, 'utf8');
  }
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

export function validateAppsScriptUrl(rawUrl) {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!trimmed) return '';
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('URL Google Apps Script không hợp lệ.');
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error('URL Google Apps Script phải dùng giao thức https://.');
  }
  return trimmed;
}

export class GoogleSheetsSyncService {
  constructor(options = {}) {
    const cwd = options.cwd || process.cwd();
    this.configPath = options.configPath || path.join(cwd, 'google-sheets-config.json');
    this.pendingPath = options.pendingPath || path.join(cwd, 'google-sheets-pending.json');
    this.scriptPath = options.scriptPath || DEFAULT_SCRIPT_PATH;
    this.fetchImpl = options.fetchImpl !== undefined ? options.fetchImpl : globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.lastError = null;
  }

  getDefaultConfig() {
    return {
      enabled: false,
      webAppUrl: '',
      secretToken: '',
      machineName: os.hostname() || 'local-pc',
      autoPushBatch: true,
      autoPullBeforeUpload: true,
      pushFailedRows: true,
      lastTestAt: null,
      lastSyncAt: null,
      spreadsheetName: null,
      spreadsheetUrl: null,
      pullCursors: {},
    };
  }

  getConfig() {
    const stored = readJsonSafe(this.configPath, {});
    return {
      ...this.getDefaultConfig(),
      ...(stored && typeof stored === 'object' ? stored : {}),
    };
  }

  updateConfig(patch = {}) {
    const current = this.getConfig();
    const nextUrl = patch.webAppUrl !== undefined ? validateAppsScriptUrl(patch.webAppUrl) : current.webAppUrl;
    const nextEnabled = patch.enabled !== undefined ? Boolean(patch.enabled) : current.enabled;

    if (nextEnabled && !nextUrl) {
      throw new Error('Vui lòng nhập URL Web App của Google Apps Script trước khi bật đồng bộ.');
    }

    const updated = {
      ...current,
      enabled: nextEnabled,
      webAppUrl: nextUrl,
      secretToken: patch.secretToken !== undefined ? String(patch.secretToken).trim() : current.secretToken,
      machineName: patch.machineName !== undefined
        ? (String(patch.machineName).trim().slice(0, 60) || os.hostname() || 'local-pc')
        : current.machineName,
      autoPushBatch: patch.autoPushBatch !== undefined ? Boolean(patch.autoPushBatch) : current.autoPushBatch,
      autoPullBeforeUpload: patch.autoPullBeforeUpload !== undefined ? Boolean(patch.autoPullBeforeUpload) : current.autoPullBeforeUpload,
      pushFailedRows: patch.pushFailedRows !== undefined ? Boolean(patch.pushFailedRows) : current.pushFailedRows,
      ...(patch.lastTestAt !== undefined ? { lastTestAt: patch.lastTestAt } : {}),
      ...(patch.lastSyncAt !== undefined ? { lastSyncAt: patch.lastSyncAt } : {}),
      ...(patch.spreadsheetName !== undefined ? { spreadsheetName: patch.spreadsheetName } : {}),
      ...(patch.spreadsheetUrl !== undefined ? { spreadsheetUrl: patch.spreadsheetUrl } : {}),
      ...(patch.pullCursors !== undefined ? { pullCursors: patch.pullCursors } : {}),
    };

    atomicWriteJson(this.configPath, updated);
    return updated;
  }

  isEnabled() {
    const cfg = this.getConfig();
    return Boolean(cfg.enabled && cfg.webAppUrl);
  }

  loadPendingQueue() {
    const list = readJsonSafe(this.pendingPath, []);
    return Array.isArray(list) ? list : [];
  }

  savePendingQueue(queue) {
    const bounded = Array.isArray(queue) ? queue.slice(-MAX_PENDING_ITEMS) : [];
    atomicWriteJson(this.pendingPath, bounded);
  }

  enqueuePending(item) {
    const queue = this.loadPendingQueue();
    queue.push({
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      queuedAt: new Date().toISOString(),
      ...item,
    });
    this.savePendingQueue(queue);
    return queue.length;
  }

  getStatus() {
    const config = this.getConfig();
    const queue = this.loadPendingQueue();
    let pendingRows = 0;
    for (const item of queue) {
      if (item.action === 'push_batch' && Array.isArray(item.payload?.rows)) {
        pendingRows += item.payload.rows.length;
      } else {
        pendingRows += 1;
      }
    }
    return {
      config,
      enabled: Boolean(config.enabled && config.webAppUrl),
      configured: Boolean(config.webAppUrl),
      pendingBatches: queue.length,
      pendingRows,
      lastError: this.lastError,
    };
  }

  getAppsScriptSource() {
    if (!fs.existsSync(this.scriptPath)) {
      throw new Error('Không tìm thấy file mẫu google-apps-script/Code.gs.');
    }
    return fs.readFileSync(this.scriptPath, 'utf8');
  }

  async postToScript(payload, { webAppUrl, secretToken, timeoutMs } = {}) {
    const cfg = this.getConfig();
    const targetUrl = validateAppsScriptUrl(webAppUrl !== undefined ? webAppUrl : cfg.webAppUrl);
    const token = secretToken !== undefined ? String(secretToken).trim() : cfg.secretToken;
    if (!targetUrl) {
      throw new Error('Chưa cấu hình URL Web App của Google Apps Script.');
    }
    if (typeof this.fetchImpl !== 'function') {
      throw new Error('Môi trường hiện tại không hỗ trợ fetch.');
    }

    const body = JSON.stringify({
      ...payload,
      token,
    });

    const fetchOpts = {
      method: 'POST',
      redirect: 'follow',
      headers: {
        'Content-Type': 'text/plain;charset=utf-8',
        Accept: 'application/json',
      },
      body,
    };
    if (typeof AbortSignal?.timeout === 'function') {
      fetchOpts.signal = AbortSignal.timeout(timeoutMs ?? this.timeoutMs);
    }

    const res = await this.fetchImpl(targetUrl, fetchOpts);
    const text = await res.text();

    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      const looksLikeGoogleLogin = /accounts\.google\.com|ServiceLogin|Sign in/i.test(text);
      if (looksLikeGoogleLogin) {
        throw new Error('Google yêu cầu đăng nhập. Hãy kiểm tra lại bước Deploy Apps Script và chọn "Người có quyền truy cập: Bất kỳ ai (Anyone)".');
      }
      throw new Error(`Phản hồi từ Google Apps Script không phải JSON hợp lệ (HTTP ${res.status}).`);
    }

    if (!res.ok || !parsed?.ok) {
      throw new Error(parsed?.error || `Google Apps Script trả về lỗi HTTP ${res.status}.`);
    }

    return parsed;
  }

  async testConnection({ webAppUrl, secretToken } = {}) {
    const result = await this.postToScript(
      { action: 'ping' },
      { webAppUrl, secretToken, timeoutMs: 15000 },
    );
    const nowIso = new Date().toISOString();
    this.lastError = null;

    // Persist discovered spreadsheet metadata if testing the saved (or newly provided) URL
    const current = this.getConfig();
    if (!webAppUrl || webAppUrl.trim() === current.webAppUrl) {
      this.updateConfig({
        lastTestAt: nowIso,
        spreadsheetName: result.spreadsheetName || null,
        spreadsheetUrl: result.spreadsheetUrl || null,
      });
    }

    return {
      ok: true,
      spreadsheetName: result.spreadsheetName || null,
      spreadsheetUrl: result.spreadsheetUrl || null,
      sheets: result.sheets || [],
      testedAt: nowIso,
    };
  }

  async pushBatchRows({ shopUrl, shopName = '', cdnShopId = null, rows = [] } = {}) {
    if (!this.isEnabled() || !rows.length) {
      return { ok: true, skipped: true, inserted: 0, updated: 0 };
    }

    const cfg = this.getConfig();
    const shopOrigin = getShopOriginKey(shopUrl);
    const payload = {
      action: 'push_batch',
      shopOrigin,
      shopName: shopName || shopOrigin.replace(/^https?:\/\//i, ''),
      cdnShopId: cdnShopId || '',
      machineName: cfg.machineName,
      rows,
    };

    try {
      const result = await this.postToScript(payload);
      this.lastError = null;
      this.updateConfig({ lastSyncAt: new Date().toISOString() });
      return {
        ok: true,
        queued: false,
        sheetName: result.sheetName || null,
        inserted: result.inserted || 0,
        updated: result.updated || 0,
      };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      this.lastError = errMsg;
      const pendingBatches = this.enqueuePending({
        action: 'push_batch',
        payload,
      });
      return {
        ok: false,
        queued: true,
        pendingBatches,
        error: errMsg,
      };
    }
  }

  async pushRunSummary(summary = {}) {
    if (!this.isEnabled()) {
      return { ok: true, skipped: true };
    }

    const cfg = this.getConfig();
    const shopOrigin = summary.shopOrigin || getShopOriginKey(summary.shopUrl || '');
    const payload = {
      action: 'push_run_summary',
      startedAt: summary.startedAt || '',
      finishedAt: summary.finishedAt || new Date().toISOString(),
      shopName: summary.shopName || shopOrigin.replace(/^https?:\/\//i, ''),
      shopOrigin,
      cdnShopId: summary.cdnShopId || '',
      status: summary.status || '',
      total: Number(summary.total || 0),
      uploadedCount: Number(summary.uploadedCount || 0),
      verifiedCount: Number(summary.verifiedCount || 0),
      retriedSuccessCount: Number(summary.retriedSuccessCount || 0),
      failedCount: Number(summary.failedCount || 0),
      skippedCount: Number(summary.skippedCount || 0),
      machineName: cfg.machineName,
      folderPath: summary.folderPath || '',
    };

    try {
      await this.postToScript(payload);
      this.lastError = null;
      this.updateConfig({ lastSyncAt: new Date().toISOString() });
      return { ok: true, queued: false };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      this.lastError = errMsg;
      const pendingBatches = this.enqueuePending({
        action: 'push_run_summary',
        payload,
      });
      return { ok: false, queued: true, pendingBatches, error: errMsg };
    }
  }

  async flushPendingQueue() {
    const queue = this.loadPendingQueue();
    if (!queue.length) {
      return { ok: true, flushed: 0, remaining: 0 };
    }
    if (!this.isEnabled()) {
      return { ok: false, flushed: 0, remaining: queue.length, error: 'Đồng bộ Google Sheets đang tắt.' };
    }

    let flushed = 0;
    const remaining = [];
    let firstError = null;

    for (let i = 0; i < queue.length; i++) {
      const item = queue[i];
      try {
        await this.postToScript(item.payload);
        flushed++;
      } catch (err) {
        firstError = err instanceof Error ? err.message : String(err);
        this.lastError = firstError;
        remaining.push(...queue.slice(i));
        break;
      }
    }

    this.savePendingQueue(remaining);
    if (flushed > 0) {
      this.updateConfig({ lastSyncAt: new Date().toISOString() });
      if (!remaining.length) this.lastError = null;
    }

    return {
      ok: remaining.length === 0,
      flushed,
      remaining: remaining.length,
      error: firstError,
    };
  }

  async pullHistoryIntoStore({
    historyPath,
    sitesStore = null,
    shopUrl = null,
    shopName = '',
    cdnShopId = null,
    scope = 'shop',
    forceFull = false,
  } = {}) {
    if (!this.isEnabled()) {
      throw new Error('Chưa bật hoặc chưa cấu hình Google Sheets.');
    }

    const normalizedScope = scope === 'all' ? 'all' : 'shop';
    const normalizedShopUrl = shopUrl ? normalizeHaravanFilesUrl(shopUrl) : null;
    const shopOrigin = normalizedShopUrl ? getShopOriginKey(normalizedShopUrl) : '';

    const sites = typeof sitesStore?.list === 'function' ? sitesStore.list() : [];
    const store = loadUploadHistoryStore(historyPath, { sites });

    // Build incremental pull cursors only for shops that already have local history
    const cfg = this.getConfig();
    const savedCursors = cfg.pullCursors && typeof cfg.pullCursors === 'object' ? cfg.pullCursors : {};
    const requestCursors = {};
    if (!forceFull) {
      if (normalizedScope === 'shop') {
        const localCount = shopOrigin && store.shops?.[shopOrigin]?.files
          ? Object.keys(store.shops[shopOrigin].files).length
          : 0;
        if (localCount > 0 && savedCursors[shopOrigin]?.lastRow > 1) {
          requestCursors[shopOrigin] = {
            lastRow: Number(savedCursors[shopOrigin].lastRow),
            sheetVersion: String(savedCursors[shopOrigin].sheetVersion || ''),
          };
        }
      } else {
        for (const [origin, cursor] of Object.entries(savedCursors)) {
          const localCount = store.shops?.[origin]?.files
            ? Object.keys(store.shops[origin].files).length
            : 0;
          if (localCount > 0 && cursor?.lastRow > 1) {
            requestCursors[origin] = {
              lastRow: Number(cursor.lastRow),
              sheetVersion: String(cursor.sheetVersion || ''),
            };
          }
        }
      }
    }

    const pullTimeoutMs = Math.max(this.timeoutMs, normalizedScope === 'all' ? 60000 : 35000);
    const result = await this.postToScript(
      {
        action: 'pull',
        scope: normalizedScope,
        shopOrigin,
        shopName,
        cdnShopId: cdnShopId || '',
        format: 'grouped',
        cursors: requestCursors,
      },
      { timeoutMs: pullTimeoutMs },
    );

    let addedCount = 0;
    let updatedCount = 0;
    let fetchedCount = 0;
    let dirty = false;
    const touchedOrigins = new Set();

    // Build quick lookup from cdnShopId / origin -> site for mapping pulled rows accurately
    const siteByCdnId = new Map();
    const siteByOrigin = new Map();
    for (const s of sites) {
      if (s?.url) {
        const orig = getShopOriginKey(s.url);
        if (orig) siteByOrigin.set(orig, s);
        if (s.cdn_shop_id) siteByCdnId.set(String(s.cdn_shop_id), s);
      }
    }

    // Per-pull caches to avoid O(N^2) bucket scans & N synchronous disk reads
    const normalizedUrlCache = new Map();
    const claimedCdnPairs = new Set();
    const boundSitePairs = new Set();
    const bucketCache = new Map();

    const resolveCachedShop = (rawOrigin) => {
      const key = String(rawOrigin || '').trim();
      if (!key) return null;
      let cached = normalizedUrlCache.get(key);
      if (cached === undefined) {
        if (/^https?:\/\//i.test(key)) {
          const normUrl = normalizeHaravanFilesUrl(key);
          cached = { url: normUrl, origin: getShopOriginKey(normUrl) };
        } else {
          cached = null;
        }
        normalizedUrlCache.set(key, cached);
      }
      return cached;
    };

    const mergeRow = (fileName, url, id, uploadedAt, relativePath, rowOrigin, rowCdnId) => {
      if (typeof fileName !== 'string' || !fileName.trim() || typeof url !== 'string' || !url.trim()) {
        return;
      }

      fetchedCount++;
      const cleanFileName = fileName.trim();
      const cleanUrl = url.trim();
      const derivedCdnId = extractCdnShopId(cleanUrl) || (rowCdnId ? String(rowCdnId).trim() : null);

      let targetShopUrl = null;
      let targetOrigin = '';

      const fromRowOrigin = resolveCachedShop(rowOrigin);
      if (fromRowOrigin) {
        targetShopUrl = fromRowOrigin.url;
        targetOrigin = fromRowOrigin.origin;
      } else if (derivedCdnId && siteByCdnId.has(derivedCdnId)) {
        const matchedSite = siteByCdnId.get(derivedCdnId);
        targetShopUrl = matchedSite.url;
        targetOrigin = getShopOriginKey(matchedSite.url);
      } else if (normalizedScope === 'shop' && normalizedShopUrl) {
        targetShopUrl = normalizedShopUrl;
        targetOrigin = shopOrigin;
      }

      if (targetShopUrl && targetOrigin) {
        if (derivedCdnId) {
          const claimKey = `${targetOrigin}|${derivedCdnId}`;
          if (!claimedCdnPairs.has(claimKey)) {
            claimedCdnPairs.add(claimKey);
            const claimRes = claimCdnBucketForShop(store, targetShopUrl, derivedCdnId);
            if (claimRes.changed) dirty = true;
            bucketCache.delete(targetOrigin);
          }

          if (typeof sitesStore?.bindCdnShopId === 'function' && !boundSitePairs.has(claimKey)) {
            boundSitePairs.add(claimKey);
            const knownSite = siteByOrigin.get(targetOrigin);
            if (knownSite && String(knownSite.cdn_shop_id || '') !== derivedCdnId) {
              try {
                const updatedSite = sitesStore.bindCdnShopId(targetShopUrl, derivedCdnId);
                if (updatedSite) {
                  siteByOrigin.set(targetOrigin, updatedSite);
                  if (updatedSite.cdn_shop_id) {
                    siteByCdnId.set(String(updatedSite.cdn_shop_id), updatedSite);
                  }
                }
              } catch {
                // ignore conflict
              }
            }
          }
        }

        let bucket = bucketCache.get(targetOrigin);
        if (!bucket) {
          bucket = ensureShopBucket(store, targetShopUrl, derivedCdnId);
          bucketCache.set(targetOrigin, bucket);
        } else if (derivedCdnId && !bucket.cdnShopId) {
          bucket.cdnShopId = String(derivedCdnId);
          bucket.cdnPrefix = `https://cdn.hstatic.net/files/${derivedCdnId}/file/`;
        }

        // Never allow cross-shop CDN ID pollution
        if (bucket.cdnShopId && derivedCdnId && bucket.cdnShopId !== derivedCdnId) {
          return;
        }

        const existing = bucket.files[cleanFileName];
        if (!existing || !existing.url) {
          bucket.files[cleanFileName] = {
            uploadedAt: uploadedAt || new Date().toISOString(),
            url: cleanUrl,
            id: id !== '' && id !== undefined ? id : null,
            relativePath: relativePath || cleanFileName,
          };
          addedCount++;
          dirty = true;
          touchedOrigins.add(targetOrigin);
        } else {
          const remoteTs = uploadedAt ? Date.parse(uploadedAt) : Number.NaN;
          const localTs = existing.uploadedAt ? Date.parse(existing.uploadedAt) : Number.NaN;
          const remoteIsNewer = Number.isFinite(remoteTs) && (!Number.isFinite(localTs) || remoteTs > localTs);
          const fillsMissingId = existing.id == null && id != null && id !== '';
          if (remoteIsNewer || fillsMissingId) {
            bucket.files[cleanFileName] = {
              uploadedAt: remoteIsNewer ? uploadedAt : existing.uploadedAt,
              url: remoteIsNewer ? cleanUrl : existing.url,
              id: id !== '' && id !== undefined && id !== null ? id : existing.id,
              relativePath: existing.relativePath || relativePath || cleanFileName,
            };
            updatedCount++;
            dirty = true;
            touchedOrigins.add(targetOrigin);
          }
        }
      } else if (derivedCdnId) {
        if (!store.unassignedByCdnShopId[derivedCdnId]) {
          store.unassignedByCdnShopId[derivedCdnId] = {
            cdnShopId: derivedCdnId,
            cdnPrefix: `https://cdn.hstatic.net/files/${derivedCdnId}/file/`,
            files: {},
          };
        }
        if (!store.unassignedByCdnShopId[derivedCdnId].files[cleanFileName]) {
          store.unassignedByCdnShopId[derivedCdnId].files[cleanFileName] = {
            uploadedAt: uploadedAt || new Date().toISOString(),
            url: cleanUrl,
            id: id !== '' && id !== undefined ? id : null,
            relativePath: relativePath || cleanFileName,
          };
          addedCount++;
          dirty = true;
        }
      }
    };

    const nextCursors = { ...savedCursors };
    let cursorsChanged = false;
    let incremental = false;

    if (Array.isArray(result.shops)) {
      for (const group of result.shops) {
        if (!group || typeof group !== 'object') continue;
        const groupOrigin = String(group.shopOrigin || '').trim().toLowerCase();
        const groupCdnId = String(group.cdnShopId || '').trim();
        if (group.incremental) incremental = true;
        if (groupOrigin && Number(group.lastRow) > 1) {
          nextCursors[groupOrigin] = {
            lastRow: Number(group.lastRow),
            sheetVersion: String(group.sheetVersion || ''),
            sheetName: group.sheetName || null,
            updatedAt: new Date().toISOString(),
          };
          cursorsChanged = true;
        }
        const groupRows = Array.isArray(group.rows) ? group.rows : [];
        for (const tuple of groupRows) {
          if (Array.isArray(tuple)) {
            const [fileName, url, id, uploadedAt, relativePath, rowOrigin, rowCdnId] = tuple;
            mergeRow(fileName, url, id, uploadedAt, relativePath, rowOrigin || groupOrigin, rowCdnId || groupCdnId);
          } else if (tuple && typeof tuple === 'object') {
            mergeRow(
              tuple.fileName,
              tuple.url,
              tuple.id,
              tuple.uploadedAt,
              tuple.relativePath,
              tuple.shopOrigin || groupOrigin,
              tuple.cdnShopId || groupCdnId,
            );
          }
        }
      }
    } else if (Array.isArray(result.rows)) {
      for (const tuple of result.rows) {
        if (Array.isArray(tuple)) {
          const [fileName, url, id, uploadedAt, relativePath, rowOrigin, rowCdnId] = tuple;
          mergeRow(fileName, url, id, uploadedAt, relativePath, rowOrigin, rowCdnId);
        } else if (tuple && typeof tuple === 'object') {
          mergeRow(
            tuple.fileName,
            tuple.url,
            tuple.id,
            tuple.uploadedAt,
            tuple.relativePath,
            tuple.shopOrigin,
            tuple.cdnShopId,
          );
        }
      }
    }

    if (dirty) {
      saveUploadHistoryStore(historyPath, store);
    }

    const nowIso = new Date().toISOString();
    this.lastError = null;
    this.updateConfig({
      lastSyncAt: nowIso,
      ...(result.spreadsheetName ? { spreadsheetName: result.spreadsheetName } : {}),
      ...(result.spreadsheetUrl ? { spreadsheetUrl: result.spreadsheetUrl } : {}),
      ...(cursorsChanged ? { pullCursors: nextCursors } : {}),
    });

    return {
      ok: true,
      scope: normalizedScope,
      fetchedCount,
      addedCount,
      updatedCount,
      incremental,
      shopsUpdated: touchedOrigins.size,
      spreadsheetName: result.spreadsheetName || null,
      spreadsheetUrl: result.spreadsheetUrl || null,
    };
  }

  async pushLocalHistoryToSheet({
    historyPath,
    sitesStore = null,
    shopUrl = null,
    shopName = '',
    scope = 'shop',
    chunkSize = DEFAULT_PUSH_CHUNK_SIZE,
  } = {}) {
    if (!this.isEnabled()) {
      throw new Error('Chưa bật hoặc chưa cấu hình Google Sheets.');
    }

    // Flush any queued batches first
    await this.flushPendingQueue();

    const sites = typeof sitesStore?.list === 'function' ? sitesStore.list() : [];
    const store = loadUploadHistoryStore(historyPath, { sites });
    const cfg = this.getConfig();
    const safeChunk = Math.max(20, Math.min(500, Number(chunkSize) || DEFAULT_PUSH_CHUNK_SIZE));

    const targets = [];
    if (scope === 'all') {
      const siteByOrigin = new Map();
      for (const s of sites) {
        if (s?.url) siteByOrigin.set(getShopOriginKey(s.url), s);
      }
      for (const [origin, bucket] of Object.entries(store.shops || {})) {
        const site = siteByOrigin.get(origin);
        targets.push({
          shopUrl: bucket.shopUrl || `${origin}/admin/settings/files`,
          shopName: site?.name || origin.replace(/^https?:\/\//i, ''),
          cdnShopId: bucket.cdnShopId || site?.cdn_shop_id || '',
          files: bucket.files || {},
        });
      }
    } else {
      if (!shopUrl) {
        throw new Error('Thiếu thông tin cửa hàng cần đẩy lịch sử.');
      }
      const normalizedUrl = normalizeHaravanFilesUrl(shopUrl);
      const origin = getShopOriginKey(normalizedUrl);
      const site = sites.find((s) => getShopOriginKey(s.url) === origin) || null;
      const files = getShopHistoryFiles(store, normalizedUrl);
      targets.push({
        shopUrl: normalizedUrl,
        shopName: shopName || site?.name || origin.replace(/^https?:\/\//i, ''),
        cdnShopId: store.shops[origin]?.cdnShopId || site?.cdn_shop_id || '',
        files,
      });
    }

    let totalRows = 0;
    let totalInserted = 0;
    let totalUpdated = 0;
    let chunksSent = 0;

    for (const target of targets) {
      const entries = Object.entries(target.files);
      if (!entries.length) continue;

      const allRows = entries.map(([fileName, entry]) => ({
        fileName,
        url: entry.url || '',
        id: entry.id ?? '',
        uploadedAt: entry.uploadedAt || '',
        relativePath: entry.relativePath || fileName,
        status: 'Thành công',
        note: 'Đồng bộ từ lịch sử cục bộ',
        cdnShopId: extractCdnShopId(entry.url) || target.cdnShopId || '',
        machine: cfg.machineName,
      }));

      for (let i = 0; i < allRows.length; i += safeChunk) {
        const chunk = allRows.slice(i, i + safeChunk);
        const res = await this.postToScript({
          action: 'push_batch',
          shopOrigin: getShopOriginKey(target.shopUrl),
          shopName: target.shopName,
          cdnShopId: target.cdnShopId,
          machineName: cfg.machineName,
          rows: chunk,
        });
        totalRows += chunk.length;
        totalInserted += Number(res.inserted || 0);
        totalUpdated += Number(res.updated || 0);
        chunksSent++;
      }
    }

    this.lastError = null;
    this.updateConfig({ lastSyncAt: new Date().toISOString() });

    return {
      ok: true,
      scope,
      totalRows,
      inserted: totalInserted,
      updated: totalUpdated,
      chunksSent,
    };
  }
}

export const defaultGoogleSheetsSync = new GoogleSheetsSyncService();
