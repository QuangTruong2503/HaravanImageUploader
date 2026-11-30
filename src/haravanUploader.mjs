import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';

export const DEFAULT_HARAVAN_FILES_URL = 'https://minhtriet-com-vn.myharavan.com/admin/settings/files';
export const UPLOAD_API_PART = '/admin/call/com_api/files/media/storage/upload';
export const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif']);

const MAX_LOGS = 400;
const DEFAULT_BATCH_SIZE = 25;
const DEFAULT_BATCH_DELAY_MS = 1800;
const DEFAULT_BATCH_TIMEOUT_MS = 120000;
const DEFAULT_BATCH_IDLE_TIMEOUT_MS = 60000;
const DEFAULT_MAX_BATCH_TIMEOUT_MS = 300000;
const DEFAULT_RESPONSE_JSON_TIMEOUT_MS = 20000;
const DEFAULT_GRACE_PERIOD_MS = 1000;
const DEFAULT_VERIFY_ATTEMPTS = 1;
const DEFAULT_VERIFY_DELAY_MS = 2000;
const DEFAULT_AUTO_RETRY_MAX = 2;
const DEFAULT_RETRY_DELAYS_MS = [5000, 15000];
const DEFAULT_RETRY_SUB_BATCH_SIZE = 5;
const DEFAULT_NETWORK_CHECK_RETRIES = 6;
const DEFAULT_NETWORK_CHECK_INTERVAL_MS = 5000;
const CLOCK_SKEW_TOLERANCE_MS = 5 * 60 * 1000;
const LOGIN_WAIT_TIMEOUT_MS = 300000;

export function cleanFolderPath(rawPath) {
  if (typeof rawPath !== 'string') return '';
  const trimmed = rawPath.trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

export function normalizeHaravanFilesUrl(input) {
  const raw = typeof input === 'string' && input.trim() ? input.trim() : DEFAULT_HARAVAN_FILES_URL;
  const withProtocol = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
  let parsed;
  try {
    parsed = new URL(withProtocol);
  } catch {
    throw new Error('URL Haravan không hợp lệ. Ví dụ: https://minhtriet-com-vn.myharavan.com/admin/settings/files');
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error('URL Haravan phải dùng giao thức http hoặc https.');
  }
  if (!parsed.pathname || parsed.pathname === '/' || !parsed.pathname.includes('/admin/settings/files')) {
    return `${parsed.origin}/admin/settings/files`;
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
}

export function isHaravanLoginUrl(url) {
  if (!url) return true;
  const lower = String(url).toLowerCase();
  return (
    lower.includes('accounts.haravan.com')
    || lower.includes('/admin/auth')
    || lower.includes('/account/login')
    || lower.includes('/login')
    || !lower.includes('/admin/settings/files')
  );
}

export function scanImagesRecursive(rootDir) {
  const cleaned = cleanFolderPath(rootDir);
  if (!cleaned) {
    throw new Error('Vui lòng nhập hoặc chọn đường dẫn thư mục ảnh.');
  }
  const resolvedRoot = path.resolve(cleaned);
  if (!fs.existsSync(resolvedRoot)) {
    throw new Error(`Không tìm thấy thư mục: ${resolvedRoot}`);
  }
  const stat = fs.statSync(resolvedRoot);
  if (!stat.isDirectory()) {
    throw new Error(`Đường dẫn không phải là thư mục: ${resolvedRoot}`);
  }

  const results = [];
  const walk = (currentDir) => {
    const entries = fs.readdirSync(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile() && IMAGE_EXTS.has(path.extname(entry.name).toLowerCase())) {
        let size = 0;
        try {
          size = fs.statSync(fullPath).size;
        } catch {
          size = 0;
        }
        results.push({
          fullPath,
          relativePath: path.relative(resolvedRoot, fullPath),
          fileName: entry.name,
          size,
        });
      }
    }
  };

  walk(resolvedRoot);
  results.sort((a, b) => a.fileName.localeCompare(b.fileName, 'vi') || a.relativePath.localeCompare(b.relativePath, 'vi'));

  const byLowerName = new Map();
  for (const item of results) {
    const key = item.fileName.toLowerCase();
    const list = byLowerName.get(key) || [];
    list.push(item.relativePath);
    byLowerName.set(key, list);
  }

  const duplicateNames = [];
  for (const [, paths] of byLowerName.entries()) {
    if (paths.length > 1) {
      duplicateNames.push({
        fileName: path.basename(paths[0]),
        count: paths.length,
        paths,
      });
    }
  }

  return {
    rootDir: resolvedRoot,
    files: results,
    duplicateNames,
  };
}

const HISTORY_SCHEMA_VERSION = 2;

export function getShopOriginKey(shopUrl) {
  try {
    return new URL(normalizeHaravanFilesUrl(shopUrl)).origin.toLowerCase();
  } catch {
    return '';
  }
}

export function extractCdnShopId(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  const match = rawUrl.trim().match(/\/files\/(\d+)\/file\//i);
  return match ? match[1] : null;
}

export function stripHaravanDuplicateHash(fileName) {
  if (typeof fileName !== 'string' || !fileName) return '';
  const ext = path.extname(fileName);
  const stem = ext ? fileName.slice(0, -ext.length) : fileName;
  const stripped = stem.replace(/_[0-9a-f]{32}$/i, '');
  return `${stripped}${ext}`;
}

function createEmptyHistoryStore() {
  return {
    version: HISTORY_SCHEMA_VERSION,
    shops: {},
    unassignedByCdnShopId: {},
  };
}

function sanitizeHistoryFileMap(files) {
  if (!files || typeof files !== 'object' || Array.isArray(files)) return {};
  const result = {};
  for (const [key, entry] of Object.entries(files)) {
    if (entry && typeof entry === 'object' && typeof entry.url === 'string' && entry.url.trim()) {
      result[key] = { ...entry };
    }
  }
  return result;
}

export function normalizeUploadHistoryStore(raw) {
  const store = createEmptyHistoryStore();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return store;
  }

  if (raw.version === HISTORY_SCHEMA_VERSION && raw.shops && typeof raw.shops === 'object') {
    for (const [rawOrigin, bucket] of Object.entries(raw.shops)) {
      if (!bucket || typeof bucket !== 'object') continue;
      const shopOrigin = getShopOriginKey(bucket.shopUrl || rawOrigin) || rawOrigin.toLowerCase();
      const files = sanitizeHistoryFileMap(bucket.files);
      let cdnShopId = bucket.cdnShopId ? String(bucket.cdnShopId) : null;
      let cdnPrefix = bucket.cdnPrefix || null;
      if (!cdnShopId || !cdnPrefix) {
        const firstEntry = Object.values(files)[0];
        if (firstEntry?.url) {
          if (!cdnShopId) cdnShopId = extractCdnShopId(firstEntry.url);
          if (!cdnPrefix) cdnPrefix = extractCdnPrefix(firstEntry.url);
        }
      }
      store.shops[shopOrigin] = {
        shopUrl: bucket.shopUrl ? normalizeHaravanFilesUrl(bucket.shopUrl) : `${shopOrigin}/admin/settings/files`,
        cdnShopId,
        cdnPrefix,
        files,
      };
    }

    if (raw.unassignedByCdnShopId && typeof raw.unassignedByCdnShopId === 'object') {
      for (const [cdnId, bucket] of Object.entries(raw.unassignedByCdnShopId)) {
        if (!bucket || typeof bucket !== 'object') continue;
        const files = sanitizeHistoryFileMap(bucket.files);
        if (!Object.keys(files).length) continue;
        const firstEntry = Object.values(files)[0];
        const key = String(bucket.cdnShopId || cdnId);
        store.unassignedByCdnShopId[key] = {
          cdnShopId: key,
          cdnPrefix: bucket.cdnPrefix || extractCdnPrefix(firstEntry?.url) || null,
          files,
        };
      }
    }
    return store;
  }

  // Legacy v1 flat format: group cleanly by Haravan CDN shop ID so shops never collide
  for (const [fileName, entry] of Object.entries(raw)) {
    if (!entry || typeof entry !== 'object' || typeof entry.url !== 'string' || !entry.url.trim()) {
      continue;
    }
    const cdnShopId = extractCdnShopId(entry.url) || 'unknown';
    if (!store.unassignedByCdnShopId[cdnShopId]) {
      store.unassignedByCdnShopId[cdnShopId] = {
        cdnShopId,
        cdnPrefix: extractCdnPrefix(entry.url) || (cdnShopId !== 'unknown' ? `https://cdn.hstatic.net/files/${cdnShopId}/file/` : null),
        files: {},
      };
    }
    store.unassignedByCdnShopId[cdnShopId].files[fileName] = { ...entry };
  }

  return store;
}

export function ensureShopBucket(store, shopUrl, cdnShopId = null) {
  const normalizedUrl = normalizeHaravanFilesUrl(shopUrl);
  const shopOrigin = getShopOriginKey(normalizedUrl);
  if (!store.shops[shopOrigin]) {
    store.shops[shopOrigin] = {
      shopUrl: normalizedUrl,
      cdnShopId: cdnShopId || null,
      cdnPrefix: cdnShopId ? `https://cdn.hstatic.net/files/${cdnShopId}/file/` : null,
      files: {},
    };
  } else {
    store.shops[shopOrigin].shopUrl = normalizedUrl;
    if (cdnShopId && !store.shops[shopOrigin].cdnShopId) {
      store.shops[shopOrigin].cdnShopId = String(cdnShopId);
    }
    if (cdnShopId && !store.shops[shopOrigin].cdnPrefix) {
      store.shops[shopOrigin].cdnPrefix = `https://cdn.hstatic.net/files/${cdnShopId}/file/`;
    }
  }
  return store.shops[shopOrigin];
}

export function claimCdnBucketForShop(store, shopUrl, cdnShopId) {
  if (!shopUrl || !cdnShopId) return { claimedCount: 0, changed: false };
  const cleanId = String(cdnShopId).trim();
  if (!cleanId) return { claimedCount: 0, changed: false };

  const normalizedUrl = normalizeHaravanFilesUrl(shopUrl);
  const shopOrigin = getShopOriginKey(normalizedUrl);
  const hadBucket = Boolean(store.shops[shopOrigin]);
  const prevCdnId = store.shops[shopOrigin]?.cdnShopId || null;
  const bucket = ensureShopBucket(store, normalizedUrl, cleanId);
  let changed = !hadBucket || prevCdnId !== cleanId;
  bucket.cdnShopId = cleanId;
  bucket.cdnPrefix = `https://cdn.hstatic.net/files/${cleanId}/file/`;

  let claimedCount = 0;
  const legacyBucket = store.unassignedByCdnShopId[cleanId];
  if (legacyBucket && legacyBucket.files) {
    for (const [fileName, entry] of Object.entries(legacyBucket.files)) {
      if (!bucket.files[fileName]) {
        bucket.files[fileName] = { ...entry };
        claimedCount++;
      }
    }
    delete store.unassignedByCdnShopId[cleanId];
    changed = true;
  }

  // If another shop bucket previously had entries from this CDN ID, don't steal; only clean obvious cross-shop mismatches inside this bucket
  for (const [fileName, entry] of Object.entries(bucket.files)) {
    const entryCdnId = extractCdnShopId(entry?.url);
    if (entryCdnId && entryCdnId !== cleanId) {
      delete bucket.files[fileName];
      changed = true;
    }
  }

  return { claimedCount, changed };
}

export function reconcileHistoryStoreWithSites(store, sites = []) {
  let changed = false;
  if (!Array.isArray(sites)) return false;
  for (const site of sites) {
    if (site?.url && site?.cdn_shop_id) {
      const res = claimCdnBucketForShop(store, site.url, site.cdn_shop_id);
      if (res.changed) changed = true;
    }
  }
  return changed;
}

export function getShopHistoryFiles(store, shopUrl, { sites = [] } = {}) {
  if (!store || !shopUrl) return {};
  if (sites.length) {
    reconcileHistoryStoreWithSites(store, sites);
  }
  const shopOrigin = getShopOriginKey(shopUrl);
  const bucket = store.shops?.[shopOrigin];
  if (!bucket || !bucket.files) return {};

  const expectedCdnId = bucket.cdnShopId || null;
  const filtered = {};
  for (const [fileName, entry] of Object.entries(bucket.files)) {
    if (!entry?.url) continue;
    if (expectedCdnId) {
      const entryCdnId = extractCdnShopId(entry.url);
      if (entryCdnId && entryCdnId !== expectedCdnId) continue;
    }
    filtered[fileName] = entry;
  }
  return filtered;
}

function findHistoryMatchInShop(shopFiles, fileName) {
  if (!shopFiles || !fileName) return null;
  if (shopFiles[fileName]?.url) return shopFiles[fileName];
  const lower = fileName.toLowerCase();
  for (const [key, entry] of Object.entries(shopFiles)) {
    if (key.toLowerCase() === lower && entry?.url) {
      return entry;
    }
  }
  return null;
}

function countFileInOtherShops(store, fileName, currentShopOrigin, currentCdnShopId = null) {
  if (!store || !fileName) return 0;
  const lower = fileName.toLowerCase();
  let count = 0;

  for (const [origin, bucket] of Object.entries(store.shops || {})) {
    if (origin === currentShopOrigin) continue;
    if (currentCdnShopId && bucket?.cdnShopId === currentCdnShopId) continue;
    const files = bucket?.files || {};
    if (files[fileName]?.url || Object.keys(files).some((k) => k.toLowerCase() === lower && files[k]?.url)) {
      count++;
    }
  }

  for (const [cdnId, bucket] of Object.entries(store.unassignedByCdnShopId || {})) {
    if (currentCdnShopId && cdnId === currentCdnShopId) continue;
    const files = bucket?.files || {};
    if (files[fileName]?.url || Object.keys(files).some((k) => k.toLowerCase() === lower && files[k]?.url)) {
      count++;
    }
  }

  return count;
}

export function getHistoryStoreSummary(store) {
  const byShop = {};
  let totalCount = 0;

  for (const [origin, bucket] of Object.entries(store?.shops || {})) {
    const count = Object.keys(bucket?.files || {}).length;
    totalCount += count;
    byShop[origin] = {
      shopUrl: bucket.shopUrl || `${origin}/admin/settings/files`,
      cdnShopId: bucket.cdnShopId || null,
      cdnPrefix: bucket.cdnPrefix || null,
      count,
    };
  }

  const unassigned = Object.entries(store?.unassignedByCdnShopId || {})
    .map(([cdnShopId, bucket]) => {
      const keys = Object.keys(bucket?.files || {});
      totalCount += keys.length;
      return {
        cdnShopId,
        cdnPrefix: bucket?.cdnPrefix || null,
        count: keys.length,
        sampleFileName: keys[0] || null,
      };
    })
    .filter((item) => item.count > 0)
    .sort((a, b) => b.count - a.count);

  return { totalCount, byShop, unassigned };
}

export function loadUploadHistoryStore(historyPath, { sites = [] } = {}) {
  try {
    if (!fs.existsSync(historyPath)) return createEmptyHistoryStore();
    const raw = fs.readFileSync(historyPath, 'utf8');
    const parsed = JSON.parse(raw);
    const store = normalizeUploadHistoryStore(parsed);
    if (sites.length) {
      reconcileHistoryStoreWithSites(store, sites);
    }
    return store;
  } catch {
    return createEmptyHistoryStore();
  }
}

export function saveUploadHistoryStore(historyPath, store) {
  const dir = path.dirname(historyPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  // Create a one-time backup when upgrading a legacy v1 flat history file to v2
  try {
    if (fs.existsSync(historyPath)) {
      const backupPath = `${historyPath}.v1.backup.json`;
      if (!fs.existsSync(backupPath)) {
        const currentRaw = fs.readFileSync(historyPath, 'utf8');
        const currentParsed = JSON.parse(currentRaw);
        if (currentParsed && typeof currentParsed === 'object' && currentParsed.version !== HISTORY_SCHEMA_VERSION && Object.keys(currentParsed).length > 0) {
          fs.writeFileSync(backupPath, currentRaw, 'utf8');
        }
      }
    }
  } catch {
    // Ignore backup errors
  }

  const normalized = normalizeUploadHistoryStore(store);
  const serialized = JSON.stringify(normalized, null, 2);
  const tmpPath = `${historyPath}.tmp`;
  try {
    fs.writeFileSync(tmpPath, serialized, 'utf8');
    fs.renameSync(tmpPath, historyPath);
  } catch {
    fs.writeFileSync(historyPath, serialized, 'utf8');
  }
}

export function loadUploadHistory(historyPath, shopUrl = null, options = {}) {
  const store = loadUploadHistoryStore(historyPath, options);
  if (shopUrl) {
    return getShopHistoryFiles(store, shopUrl, options);
  }
  const merged = {};
  for (const bucket of Object.values(store.unassignedByCdnShopId)) {
    Object.assign(merged, bucket.files);
  }
  for (const bucket of Object.values(store.shops)) {
    Object.assign(merged, bucket.files);
  }
  return merged;
}

export function saveUploadHistory(historyPath, historyOrStore, shopUrl = null) {
  if (historyOrStore && historyOrStore.version === HISTORY_SCHEMA_VERSION && historyOrStore.shops) {
    saveUploadHistoryStore(historyPath, historyOrStore);
    return;
  }
  if (shopUrl) {
    const store = loadUploadHistoryStore(historyPath);
    const bucket = ensureShopBucket(store, shopUrl);
    bucket.files = sanitizeHistoryFileMap(historyOrStore);
    const first = Object.values(bucket.files)[0];
    if (first?.url && !bucket.cdnShopId) {
      bucket.cdnShopId = extractCdnShopId(first.url);
      bucket.cdnPrefix = extractCdnPrefix(first.url);
    }
    saveUploadHistoryStore(historyPath, store);
    return;
  }
  saveUploadHistoryStore(historyPath, normalizeUploadHistoryStore(historyOrStore));
}

export function formatHistoryExport(historyOrStore, format = 'json', { shopUrl = null, scope = 'shop' } = {}) {
  const isV2 = Boolean(historyOrStore && historyOrStore.version === HISTORY_SCHEMA_VERSION && historyOrStore.shops);
  const exportAll = scope === 'all' || (isV2 && !shopUrl);
  let rows = [];
  let fileSlug = '';

  if (isV2) {
    if (exportAll) {
      for (const [origin, bucket] of Object.entries(historyOrStore.shops || {})) {
        const shopHost = origin.replace(/^https?:\/\//i, '');
        for (const [fileName, entry] of Object.entries(bucket.files || {})) {
          rows.push({
            shop: shopHost,
            cdnShopId: bucket.cdnShopId || extractCdnShopId(entry?.url) || '',
            fileName,
            cdnUrl: entry?.url || '',
            id: entry?.id ?? '',
            uploadedAt: entry?.uploadedAt || '',
          });
        }
      }
      for (const [cdnShopId, bucket] of Object.entries(historyOrStore.unassignedByCdnShopId || {})) {
        for (const [fileName, entry] of Object.entries(bucket.files || {})) {
          rows.push({
            shop: `cdn-${cdnShopId}`,
            cdnShopId,
            fileName,
            cdnUrl: entry?.url || '',
            id: entry?.id ?? '',
            uploadedAt: entry?.uploadedAt || '',
          });
        }
      }
      fileSlug = '-all-shops';
    } else {
      const shopFiles = getShopHistoryFiles(historyOrStore, shopUrl);
      const origin = getShopOriginKey(shopUrl);
      const hostSlug = origin.replace(/^https?:\/\//i, '').replace(/[^a-z0-9.-]+/gi, '-');
      fileSlug = hostSlug ? `-${hostSlug}` : '';
      rows = Object.entries(shopFiles).map(([fileName, entry]) => ({
        fileName,
        cdnUrl: entry?.url || '',
        id: entry?.id ?? '',
        uploadedAt: entry?.uploadedAt || '',
      }));
    }
  } else {
    rows = Object.entries(historyOrStore || {}).map(([fileName, entry]) => ({
      fileName,
      cdnUrl: entry?.url || '',
      id: entry?.id ?? '',
      uploadedAt: entry?.uploadedAt || '',
    }));
  }

  rows.sort((a, b) => (a.shop || '').localeCompare(b.shop || '') || a.fileName.localeCompare(b.fileName, 'vi'));

  const dateStamp = new Date().toISOString().slice(0, 10);

  if (String(format).toLowerCase() === 'csv') {
    const escapeCsv = (value) => {
      const text = String(value ?? '');
      return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
    };
    const columns = isV2 && exportAll
      ? ['shop', 'cdnShopId', 'fileName', 'cdnUrl', 'id', 'uploadedAt']
      : ['fileName', 'cdnUrl', 'id', 'uploadedAt'];
    const header = columns.join(',');
    const lines = rows.map((row) => columns.map((col) => escapeCsv(row[col])).join(','));
    return {
      contentType: 'text/csv; charset=utf-8',
      fileName: `haravan-upload-urls${fileSlug}-${dateStamp}.csv`,
      body: `\uFEFF${[header, ...lines].join('\r\n')}`,
      count: rows.length,
    };
  }

  return {
    contentType: 'application/json; charset=utf-8',
    fileName: `haravan-upload-urls${fileSlug}-${dateStamp}.json`,
    body: JSON.stringify(rows, null, 2),
    count: rows.length,
  };
}

function decodeFileNameFromUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  try {
    const parsed = new URL(rawUrl);
    const segment = parsed.pathname.split('/').filter(Boolean).pop();
    if (!segment) return null;
    try {
      return decodeURIComponent(segment);
    } catch {
      return segment;
    }
  } catch {
    const noQuery = rawUrl.split('?')[0].split('#')[0];
    const segment = noQuery.split('/').filter(Boolean).pop();
    if (!segment) return null;
    try {
      return decodeURIComponent(segment);
    } catch {
      return segment;
    }
  }
}

export function extractCdnPrefix(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  const normalized = rawUrl.trim();
  const haravanMatch = normalized.match(/^(https?:\/\/[^/]+\/files\/[^/]+\/file\/)/i);
  if (haravanMatch) return haravanMatch[1];
  try {
    const parsed = new URL(normalized);
    if (parsed.hostname.toLowerCase().includes('hstatic.net')) {
      const idx = parsed.pathname.lastIndexOf('/');
      if (idx >= 0) {
        return `${parsed.origin}${parsed.pathname.slice(0, idx + 1)}`;
      }
    }
  } catch {
    // ignore
  }
  return null;
}

export function extractFileNameFromUploadRequest(request) {
  if (!request) return null;
  try {
    let headText = '';
    if (typeof request.postDataBuffer === 'function') {
      const buf = request.postDataBuffer();
      if (buf && buf.length > 0) {
        headText = buf.subarray(0, 8192).toString('utf8');
      }
    }
    if (!headText && typeof request.postData === 'function') {
      const text = request.postData();
      if (typeof text === 'string' && text.length > 0) {
        headText = text.slice(0, 8192);
      }
    }
    if (!headText) return null;

    const rfc5987 = headText.match(/filename\*\s*=\s*(?:UTF-8|utf-8)''([^\r\n;"]+)/i);
    if (rfc5987?.[1]) {
      try {
        return path.basename(decodeURIComponent(rfc5987[1].trim()));
      } catch {
        return path.basename(rfc5987[1].trim());
      }
    }

    const quoted = headText.match(/filename\s*=\s*"([^"]+)"/i);
    if (quoted?.[1]) {
      return path.basename(quoted[1].trim());
    }
  } catch {
    // ignore extraction errors
  }
  return null;
}

export function extractFileRecordsFromJson(payload) {
  const collected = [];
  const seenUrls = new Set();
  const visited = new WeakSet();

  const walk = (node, depth) => {
    if (!node || typeof node !== 'object' || depth > 7) return;
    if (visited.has(node)) return;
    visited.add(node);

    if (Array.isArray(node)) {
      for (const item of node) {
        walk(item, depth + 1);
      }
      return;
    }

    const rawUrl = node.url || node.publicUrl || node.public_url || node.src || node.link || node.fileUrl || node.file_url;
    if (typeof rawUrl === 'string' && /^https?:\/\//i.test(rawUrl.trim())) {
      const url = rawUrl.trim();
      const rawName = node.fileName || node.file_name || node.filename || node.name || node.originalName || node.original_name;
      const fileName = (typeof rawName === 'string' && rawName.trim()) ? path.basename(rawName.trim()) : decodeFileNameFromUrl(url);
      const looksLikeStorageFile = url.toLowerCase().includes('hstatic.net/files/')
        || (fileName && IMAGE_EXTS.has(path.extname(fileName).toLowerCase()));

      if (looksLikeStorageFile && fileName && !seenUrls.has(url)) {
        seenUrls.add(url);
        const sizeVal = Number(node.size ?? node.fileSize ?? node.file_size ?? 0);
        collected.push({
          id: node.id ?? node.fileId ?? node.file_id ?? null,
          fileName,
          url,
          size: Number.isFinite(sizeVal) && sizeVal > 0 ? sizeVal : null,
          createdDate: node.createdDate || node.created_date || node.createdAt || node.created_at || node.updatedDate || node.updated_date || node.updatedAt || node.updated_at || null,
        });
      }
    }

    for (const value of Object.values(node)) {
      if (value && typeof value === 'object') {
        walk(value, depth + 1);
      }
    }
  };

  walk(payload, 0);
  return collected;
}

export function matchServerFileRecord(file, records, { minTimestampMs = null, requireFreshTimestamp = false } = {}) {
  if (!file?.fileName || !Array.isArray(records) || !records.length) return null;
  const targetLower = file.fileName.toLowerCase();
  const targetStripped = stripHaravanDuplicateHash(file.fileName).toLowerCase();

  const candidates = [];
  for (const rec of records) {
    if (!rec?.url) continue;
    const recNameRaw = String(rec.fileName || '');
    const urlNameRaw = String(decodeFileNameFromUrl(rec.url) || '');
    const recNameLower = recNameRaw.toLowerCase();
    const urlNameLower = urlNameRaw.toLowerCase();
    const exactMatch = recNameLower === targetLower || urlNameLower === targetLower;
    const strippedMatch = !exactMatch && (
      stripHaravanDuplicateHash(recNameRaw).toLowerCase() === targetStripped
      || stripHaravanDuplicateHash(urlNameRaw).toLowerCase() === targetStripped
    );
    if (!exactMatch && !strippedMatch) {
      continue;
    }

    const parsedTime = rec.createdDate ? Date.parse(rec.createdDate) : Number.NaN;
    const hasValidTime = Number.isFinite(parsedTime);

    if (minTimestampMs !== null) {
      if (hasValidTime) {
        if (parsedTime < minTimestampMs) {
          continue;
        }
      } else if (requireFreshTimestamp) {
        continue;
      }
    }

    const sizeMatches = Boolean(file.size && rec.size && Number(file.size) === Number(rec.size));
    candidates.push({
      rec,
      exactMatch,
      parsedTime: hasValidTime ? parsedTime : 0,
      sizeMatches,
    });
  }

  if (!candidates.length) return null;
  candidates.sort((a, b) => (
    (Number(b.exactMatch) - Number(a.exactMatch))
    || (Number(b.sizeMatches) - Number(a.sizeMatches))
    || (b.parsedTime - a.parsedTime)
  ));
  return candidates[0].rec;
}

function buildListApiUrls(discoveredUrl, shopOrigin, { desiredLimit = 50, searchKeyword = null } = {}) {
  const urls = [];
  const addUnique = (candidate) => {
    if (candidate && !urls.includes(candidate)) {
      urls.push(candidate);
    }
  };

  if (discoveredUrl) {
    try {
      const parsed = new URL(discoveredUrl);
      const pageKeys = ['page', 'pageIndex', 'Page', 'pageNumber', 'currentPage'];
      for (const key of pageKeys) {
        if (parsed.searchParams.has(key)) parsed.searchParams.set(key, '1');
      }
      const limitKeys = ['limit', 'pageSize', 'PageSize', 'size', 'per_page', 'perPage'];
      for (const key of limitKeys) {
        if (parsed.searchParams.has(key)) {
          const current = Number.parseInt(parsed.searchParams.get(key) || '0', 10) || 0;
          parsed.searchParams.set(key, String(Math.min(100, Math.max(current, desiredLimit))));
        }
      }
      if (searchKeyword) {
        const searchKeys = ['keyword', 'search', 'q', 'query', 'fileName', 'name', 'filter'];
        const existingSearchKey = searchKeys.find((key) => parsed.searchParams.has(key));
        if (existingSearchKey) {
          parsed.searchParams.set(existingSearchKey, searchKeyword);
          addUnique(parsed.toString());
        } else {
          const withKeyword = new URL(parsed.toString());
          withKeyword.searchParams.set('keyword', searchKeyword);
          addUnique(withKeyword.toString());
        }
      } else {
        addUnique(parsed.toString());
        addUnique(discoveredUrl);
      }
    } catch {
      if (!searchKeyword) addUnique(discoveredUrl);
    }
  }

  if (!searchKeyword && shopOrigin) {
    const limit = Math.min(100, Math.max(50, desiredLimit));
    addUnique(`${shopOrigin}/admin/call/com_api/files/media/storage?page=1&limit=${limit}`);
    addUnique(`${shopOrigin}/admin/call/com_api/files/media/storage/list?page=1&limit=${limit}`);
    addUnique(`${shopOrigin}/admin/call/com_api/files/media/storage/get-list?page=1&limit=${limit}`);
  }

  return urls;
}

function isUncertainHttpStatus(status) {
  if (!Number.isFinite(status) || status === 0) return true;
  if (status === 408 || status === 429) return true;
  if (status >= 500) return true;
  return false;
}

function withPromiseTimeout(promise, timeoutMs, label = 'Timeout') {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(label)), timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

export function classifyBatchOutcome(batchFiles, batchOutcome) {
  const results = Array.isArray(batchOutcome?.results) ? batchOutcome.results : [];
  const timedOut = Boolean(batchOutcome?.timedOut);
  const remaining = batchFiles.map((file, idx) => ({ file, idx }));

  const takeMatchingFile = (nameCandidate, urlCandidate) => {
    const rawCandidates = [nameCandidate, decodeFileNameFromUrl(urlCandidate)]
      .filter((v) => typeof v === 'string' && v.trim())
      .map((v) => v.trim());

    if (!rawCandidates.length) return null;
    const exactCandidates = rawCandidates.map((v) => v.toLowerCase());
    let matchIdx = remaining.findIndex((entry) => exactCandidates.includes(entry.file.fileName.toLowerCase()));
    if (matchIdx === -1) {
      const strippedCandidates = rawCandidates.map((v) => stripHaravanDuplicateHash(v).toLowerCase());
      matchIdx = remaining.findIndex((entry) => strippedCandidates.includes(stripHaravanDuplicateHash(entry.file.fileName).toLowerCase()));
    }
    if (matchIdx === -1) return null;
    const [taken] = remaining.splice(matchIdx, 1);
    return taken.file;
  };

  const confirmed = [];
  const definiteFailed = [];
  const uncertainErrorsByName = new Map();
  const anonymousErrors = [];

  for (const item of results) {
    if (item.ok && item.url) {
      const matchedFile = takeMatchingFile(item.fileName, item.url);
      confirmed.push({ file: matchedFile, item });
    }
  }

  for (const item of results) {
    if (item.ok && item.url) continue;
    if (item.uncertain === false && item.fileName) {
      const matchedFile = takeMatchingFile(item.fileName, item.url);
      if (matchedFile) {
        definiteFailed.push({
          file: matchedFile,
          error: item.error || (item.status ? `HTTP ${item.status}` : 'Upload thất bại'),
          status: item.status ?? null,
        });
        continue;
      }
    }

    const errText = item.error || (item.status ? `HTTP ${item.status}` : 'Không nhận được phản hồi xác nhận từ Haravan');
    if (item.fileName) {
      uncertainErrorsByName.set(item.fileName.toLowerCase(), errText);
    } else {
      anonymousErrors.push(errText);
    }
  }

  let anonCursor = 0;
  const uncertain = remaining.map(({ file }) => {
    const key = file.fileName.toLowerCase();
    let error = uncertainErrorsByName.get(key) || null;
    if (!error && anonCursor < anonymousErrors.length) {
      error = anonymousErrors[anonCursor++];
    }
    if (!error) {
      error = timedOut
        ? 'Quá thời gian chờ phản hồi upload từ Haravan'
        : 'Không nhận được phản hồi xác nhận từ Haravan';
    }
    return { file, error };
  });

  return { confirmed, definiteFailed, uncertain };
}

export async function uploadBatch(page, batchFiles, timeoutOrOptions = DEFAULT_BATCH_TIMEOUT_MS) {
  const opts = typeof timeoutOrOptions === 'number'
    ? { idleTimeoutMs: timeoutOrOptions, maxTimeoutMs: Math.max(timeoutOrOptions, DEFAULT_MAX_BATCH_TIMEOUT_MS) }
    : (timeoutOrOptions || {});

  const idleTimeoutMs = opts.idleTimeoutMs ?? DEFAULT_BATCH_IDLE_TIMEOUT_MS;
  const maxTimeoutMs = opts.maxTimeoutMs ?? Math.max(idleTimeoutMs, Math.min(DEFAULT_MAX_BATCH_TIMEOUT_MS, Math.max(DEFAULT_BATCH_TIMEOUT_MS, batchFiles.length * 15000)));
  const jsonTimeoutMs = opts.jsonTimeoutMs ?? DEFAULT_RESPONSE_JSON_TIMEOUT_MS;

  const results = [];
  const requestFileMap = new WeakMap();
  let finishedCount = 0;
  let networkFailureCount = 0;

  return new Promise((resolve, reject) => {
    let settled = false;
    let idleTimer = null;
    let maxTimer = null;

    const cleanup = () => {
      if (idleTimer) clearTimeout(idleTimer);
      if (maxTimer) clearTimeout(maxTimer);
      page.off('request', onRequest);
      page.off('response', onResponse);
      page.off('requestfailed', onRequestFailed);
    };

    const finish = (payload) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        results,
        networkFailureCount,
        timedOut: Boolean(payload.timedOut),
        timeoutReason: payload.timeoutReason || null,
      });
    };

    const resetIdleTimer = () => {
      if (settled) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        finish({ timedOut: true, timeoutReason: 'idle' });
      }, idleTimeoutMs);
    };

    maxTimer = setTimeout(() => {
      finish({ timedOut: true, timeoutReason: 'max' });
    }, maxTimeoutMs);
    resetIdleTimer();

    const isUploadRequest = (req) => {
      try {
        return req && typeof req.url === 'function'
          && req.url().includes(UPLOAD_API_PART)
          && req.method() === 'POST';
      } catch {
        return false;
      }
    };

    const onRequest = (request) => {
      if (!isUploadRequest(request)) return;
      resetIdleTimer();
      const extracted = extractFileNameFromUploadRequest(request);
      if (extracted) {
        requestFileMap.set(request, extracted);
      }
    };

    const onRequestFailed = (request) => {
      if (!isUploadRequest(request)) return;
      if (settled) return;
      resetIdleTimer();
      networkFailureCount++;
      const reqFileName = requestFileMap.get(request) || extractFileNameFromUploadRequest(request);
      let failureText = 'Lỗi kết nối mạng khi upload';
      try {
        const failure = typeof request.failure === 'function' ? request.failure() : null;
        if (failure?.errorText) {
          failureText = `Lỗi mạng (${failure.errorText})`;
        }
      } catch {
        // ignore
      }
      results.push({
        ok: false,
        uncertain: true,
        networkFailed: true,
        fileName: reqFileName || null,
        url: null,
        id: null,
        status: 0,
        error: failureText,
      });
      finishedCount++;
      if (finishedCount >= batchFiles.length) {
        finish({ timedOut: false });
      }
    };

    const onResponse = async (response) => {
      let req = null;
      try {
        req = response.request();
      } catch {
        return;
      }
      if (!response.url().includes(UPLOAD_API_PART) || req?.method?.() !== 'POST') {
        return;
      }
      if (settled) return;
      resetIdleTimer();

      const reqFileName = requestFileMap.get(req) || extractFileNameFromUploadRequest(req);
      const status = typeof response.status === 'function' ? response.status() : 0;

      try {
        const json = await withPromiseTimeout(
          response.json(),
          jsonTimeoutMs,
          'Quá thời gian đọc phản hồi JSON từ Haravan',
        );
        if (settled) return;
        const fileData = json?.data?.data;
        const hasError = Boolean(json?.data?.hasError) || !response.ok();
        const ok = !hasError && Boolean(fileData?.url);
        const uncertain = !ok && (isUncertainHttpStatus(status) || (!json?.data?.errorMessage && response.ok()));

        results.push({
          ok,
          uncertain,
          networkFailed: false,
          fileName: fileData?.fileName || reqFileName || null,
          url: fileData?.url || null,
          id: fileData?.id || null,
          size: fileData?.size || null,
          createdDate: fileData?.createdDate || null,
          status,
          error: json?.data?.errorMessage || (response.ok() ? (ok ? null : 'Phản hồi upload không chứa URL') : `HTTP ${status}`),
        });
      } catch (err) {
        if (settled) return;
        networkFailureCount++;
        results.push({
          ok: false,
          uncertain: true,
          networkFailed: true,
          fileName: reqFileName || null,
          url: null,
          id: null,
          status,
          error: err instanceof Error ? err.message : String(err),
        });
      } finally {
        if (!settled) {
          resetIdleTimer();
          finishedCount++;
          if (finishedCount >= batchFiles.length) {
            finish({ timedOut: false });
          }
        }
      }
    };

    page.on('request', onRequest);
    page.on('response', onResponse);
    page.on('requestfailed', onRequestFailed);

    const fileInput = page.locator('input[type="file"]').first();
    fileInput
      .setInputFiles(batchFiles.map((file) => file.fullPath))
      .catch((err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      });
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function detectSystemBrowser() {
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || '';
    const candidates = [
      { channel: 'chrome', executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe' },
      { channel: 'chrome', executablePath: 'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe' },
      ...(localAppData ? [{ channel: 'chrome', executablePath: path.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe') }] : []),
      { channel: 'msedge', executablePath: 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe' },
      { channel: 'msedge', executablePath: 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe' },
    ];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate.executablePath)) return candidate;
    }
  } else if (process.platform === 'darwin') {
    const candidates = [
      { channel: 'chrome', executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' },
      { channel: 'msedge', executablePath: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge' },
    ];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate.executablePath)) return candidate;
    }
  }
  return null;
}

export class HaravanUploaderService extends EventEmitter {
  constructor(options = {}) {
    super();
    const cwd = options.cwd || process.cwd();
    this.profileDir = options.profileDir || path.join(cwd, '.haravan-profile');
    this.historyPath = options.historyPath || path.join(cwd, 'upload-history.json');
    this.customLaunch = Boolean(options.launchContext);
    this.launchContext = options.launchContext || ((dir, launchOpts) => chromium.launchPersistentContext(dir, launchOpts));
    this.systemBrowser = options.systemBrowser !== undefined ? options.systemBrowser : (this.customLaunch ? null : detectSystemBrowser());
    this.batchDelayMs = options.batchDelayMs ?? DEFAULT_BATCH_DELAY_MS;
    this.batchTimeoutMs = options.batchTimeoutMs ?? DEFAULT_BATCH_TIMEOUT_MS;
    this.batchIdleTimeoutMs = options.batchIdleTimeoutMs ?? (options.batchTimeoutMs !== undefined ? options.batchTimeoutMs : DEFAULT_BATCH_IDLE_TIMEOUT_MS);
    this.gracePeriodMs = options.gracePeriodMs ?? DEFAULT_GRACE_PERIOD_MS;
    this.verifyAttempts = options.verifyAttempts ?? DEFAULT_VERIFY_ATTEMPTS;
    this.verifyDelayMs = options.verifyDelayMs ?? DEFAULT_VERIFY_DELAY_MS;
    this.autoRetryMax = options.autoRetryMax ?? DEFAULT_AUTO_RETRY_MAX;
    this.retryDelaysMs = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
    this.retrySubBatchSize = options.retrySubBatchSize ?? DEFAULT_RETRY_SUB_BATCH_SIZE;
    this.networkCheckRetries = options.networkCheckRetries ?? DEFAULT_NETWORK_CHECK_RETRIES;
    this.networkCheckIntervalMs = options.networkCheckIntervalMs ?? DEFAULT_NETWORK_CHECK_INTERVAL_MS;
    this.clockSkewToleranceMs = options.clockSkewToleranceMs ?? CLOCK_SKEW_TOLERANCE_MS;
    this.loginWaitTimeoutMs = options.loginWaitTimeoutMs ?? LOGIN_WAIT_TIMEOUT_MS;
    this.fetchImpl = options.fetchImpl !== undefined ? options.fetchImpl : globalThis.fetch;
    this.customVerifyOnServer = options.verifyOnServer || null;
    this.sitesStore = options.sitesStore || null;
    this.sheetsSync = options.sheetsSync || null;

    this.loginContext = null;
    this.loginProcess = null;
    this.activeUploadPromise = null;
    this.abortFlag = false;
    this.lastRunStartedAt = null;
    this.state = this.createInitialState();
  }

  setSitesStore(sitesStore) {
    this.sitesStore = sitesStore || null;
  }

  setSheetsSync(sheetsSync) {
    this.sheetsSync = sheetsSync || null;
  }

  getSitesList() {
    try {
      return typeof this.sitesStore?.list === 'function' ? this.sitesStore.list() : [];
    } catch {
      return [];
    }
  }

  loadHistoryStore() {
    return loadUploadHistoryStore(this.historyPath, { sites: this.getSitesList() });
  }

  getHistorySummary() {
    const store = this.loadHistoryStore();
    return getHistoryStoreSummary(store);
  }

  bindShopCdnId(shopUrl, cdnShopId) {
    if (!shopUrl || !cdnShopId) return { claimedCount: 0 };
    const normalizedUrl = normalizeHaravanFilesUrl(shopUrl);
    if (typeof this.sitesStore?.bindCdnShopId === 'function') {
      try {
        this.sitesStore.bindCdnShopId(normalizedUrl, cdnShopId);
      } catch {
        // Ignore site store conflict
      }
    }
    // Load raw store before site reconciliation so claimedCount & disk persistence reflect actual newly-claimed records
    const store = loadUploadHistoryStore(this.historyPath);
    const res = claimCdnBucketForShop(store, normalizedUrl, cdnShopId);
    const reconciled = reconcileHistoryStoreWithSites(store, this.getSitesList());
    if (res.changed || reconciled) {
      saveUploadHistoryStore(this.historyPath, store);
    }
    this.emitState();
    return {
      claimedCount: res.claimedCount,
      summary: getHistoryStoreSummary(store),
    };
  }

  createInitialState() {
    const store = this.loadHistoryStore();
    const summary = getHistoryStoreSummary(store);
    const defaultOrigin = getShopOriginKey(DEFAULT_HARAVAN_FILES_URL);
    return {
      status: 'idle',
      phase: null,
      shopUrl: DEFAULT_HARAVAN_FILES_URL,
      shopCdnShopId: summary.byShop[defaultOrigin]?.cdnShopId || null,
      folderPath: '',
      batchSize: DEFAULT_BATCH_SIZE,
      skipUploaded: true,
      autoRetry: false,
      headless: false,
      batchIndex: 0,
      totalBatches: 0,
      total: 0,
      pendingTotal: 0,
      processedCount: 0,
      uploadedCount: 0,
      verifiedCount: 0,
      retriedSuccessCount: 0,
      failedCount: 0,
      skippedCount: 0,
      percent: 0,
      startedAt: null,
      finishedAt: null,
      errorCode: null,
      errorMessage: null,
      failedFiles: [],
      latestLogs: [],
      historyCount: summary.byShop[defaultOrigin]?.count || 0,
      totalHistoryCount: summary.totalCount,
      historyByShop: summary.byShop,
      unassignedCdnBuckets: summary.unassigned,
      loginWindowOpen: false,
    };
  }

  async sleepInterruptible(ms) {
    if (!ms || ms <= 0) return;
    const stepMs = 250;
    let waited = 0;
    while (waited < ms && !this.abortFlag) {
      await sleep(Math.min(stepMs, ms - waited));
      waited += stepMs;
    }
  }

  getSnapshot() {
    const store = this.loadHistoryStore();
    const summary = getHistoryStoreSummary(store);
    const activeOrigin = getShopOriginKey(this.state.shopUrl || DEFAULT_HARAVAN_FILES_URL);
    const shopInfo = summary.byShop[activeOrigin] || null;
    const sheetsPending = this.sheetsSync ? this.sheetsSync.loadPendingQueue().length : 0;
    return {
      ...this.state,
      shopCdnShopId: shopInfo?.cdnShopId || this.state.shopCdnShopId || null,
      historyCount: shopInfo?.count || 0,
      totalHistoryCount: summary.totalCount,
      historyByShop: summary.byShop,
      unassignedCdnBuckets: summary.unassigned,
      sheetsEnabled: Boolean(this.sheetsSync?.isEnabled?.()),
      sheetsPendingBatches: sheetsPending,
      loginWindowOpen: Boolean(this.loginContext || this.loginProcess),
    };
  }

  emitState() {
    this.emit('state', this.getSnapshot());
  }

  pushLog(entry) {
    const logItem = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      timestamp: new Date().toISOString(),
      level: entry.level || 'info',
      fileName: entry.fileName || null,
      relativePath: entry.relativePath || null,
      url: entry.url || null,
      message: entry.message || '',
    };
    this.state.latestLogs = [logItem, ...this.state.latestLogs].slice(0, MAX_LOGS);
    this.emitState();
  }

  scanFolder(folderPath, { skipUploaded = true, shopUrl = null } = {}) {
    const scanned = scanImagesRecursive(folderPath);
    const normalizedShopUrl = normalizeHaravanFilesUrl(shopUrl || this.state.shopUrl || DEFAULT_HARAVAN_FILES_URL);
    const shopOrigin = getShopOriginKey(normalizedShopUrl);
    const store = this.loadHistoryStore();
    const shopFiles = getShopHistoryFiles(store, normalizedShopUrl);
    const summary = getHistoryStoreSummary(store);
    const shopInfo = summary.byShop[shopOrigin] || null;
    const siteMeta = this.sitesStore?.findByShopUrl?.(normalizedShopUrl) || null;
    const shopCdnShopId = shopInfo?.cdnShopId || siteMeta?.cdn_shop_id || null;

    let uploadedCount = 0;
    let inOtherShopsCount = 0;
    const files = scanned.files.map((file) => {
      const record = findHistoryMatchInShop(shopFiles, file.fileName);
      const uploaded = Boolean(record?.url);
      if (uploaded) uploadedCount++;
      const otherShopsCount = uploaded
        ? 0
        : countFileInOtherShops(store, file.fileName, shopOrigin, shopCdnShopId);
      if (otherShopsCount > 0) inOtherShopsCount++;
      return {
        fileName: file.fileName,
        relativePath: file.relativePath,
        size: file.size,
        uploaded,
        cdnUrl: record?.url || null,
        otherShopsCount,
      };
    });

    const pendingCount = skipUploaded ? files.length - uploadedCount : files.length;

    return {
      folderPath: scanned.rootDir,
      shopUrl: normalizedShopUrl,
      shopOrigin,
      shopCdnShopId,
      totalFiles: files.length,
      uploadedCount,
      pendingCount,
      inOtherShopsCount,
      duplicateNames: scanned.duplicateNames,
      historyCount: Object.keys(shopFiles).length,
      totalHistoryCount: summary.totalCount,
      unassignedCdnBuckets: summary.unassigned,
      previewFiles: files.slice(0, 200),
      hasMorePreview: files.length > 200,
    };
  }

  async openLoginWindow(shopUrlInput) {
    if (this.activeUploadPromise) {
      throw new Error('Đang có tiến trình upload chạy. Hãy dừng tiến trình trước khi mở cửa sổ đăng nhập.');
    }

    const targetUrl = normalizeHaravanFilesUrl(shopUrlInput);
    fs.mkdirSync(this.profileDir, { recursive: true });

    if (this.systemBrowser) {
      if (this.loginProcess) {
        return { opened: true, reused: true, url: targetUrl, browser: this.systemBrowser.channel };
      }

      const child = spawn(
        this.systemBrowser.executablePath,
        [
          `--user-data-dir=${this.profileDir}`,
          '--no-first-run',
          '--no-default-browser-check',
          targetUrl,
        ],
        { stdio: 'ignore' },
      );

      this.loginProcess = child;
      this.state.loginWindowOpen = true;
      this.pushLog({
        level: 'info',
        message: `Đã mở ${this.systemBrowser.channel === 'chrome' ? 'Google Chrome' : 'Microsoft Edge'} để đăng nhập Haravan (${targetUrl}). Đăng nhập xong bạn hãy đóng toàn bộ cửa sổ trình duyệt đó để lưu phiên.`,
      });

      child.on('exit', () => {
        if (this.loginProcess === child) {
          this.loginProcess = null;
          this.state.loginWindowOpen = false;
          this.pushLog({
            level: 'info',
            message: 'Đã đóng cửa sổ đăng nhập Haravan và lưu session.',
          });
        }
      });

      child.on('error', (err) => {
        if (this.loginProcess === child) {
          this.loginProcess = null;
          this.state.loginWindowOpen = false;
          this.pushLog({
            level: 'error',
            message: `Không mở được trình duyệt hệ thống: ${err.message}`,
          });
        }
      });

      return { opened: true, reused: false, url: targetUrl, browser: this.systemBrowser.channel };
    }

    if (this.loginContext) {
      try {
        const existingPage = this.loginContext.pages()[0] || await this.loginContext.newPage();
        await existingPage.bringToFront();
        await existingPage.goto(targetUrl, { waitUntil: 'domcontentloaded' });
        return { opened: true, reused: true, url: targetUrl };
      } catch {
        this.loginContext = null;
      }
    }

    const context = await this.launchContext(this.profileDir, {
      headless: false,
      viewport: null,
    });
    this.loginContext = context;
    this.state.loginWindowOpen = true;
    this.pushLog({
      level: 'info',
      message: `Đã mở trình duyệt đăng nhập Haravan (${targetUrl}). Đăng nhập xong bạn có thể đóng cửa sổ trình duyệt để lưu phiên.`,
    });

    context.on('close', () => {
      if (this.loginContext === context) {
        this.loginContext = null;
        this.state.loginWindowOpen = false;
        this.pushLog({
          level: 'info',
          message: 'Đã đóng cửa sổ đăng nhập Haravan và lưu session.',
        });
      }
    });

    const page = context.pages()[0] || await context.newPage();
    await page.goto(targetUrl, { waitUntil: 'domcontentloaded' });

    return { opened: true, reused: false, url: targetUrl };
  }

  stopUpload() {
    if (!this.activeUploadPromise) {
      return { stopping: false, status: this.state.status };
    }
    this.abortFlag = true;
    if (this.state.status === 'running' || this.state.status === 'waiting_login') {
      this.state.status = 'stopping';
      this.pushLog({
        level: 'warning',
        message: 'Đã nhận lệnh dừng. Hệ thống sẽ dừng an toàn sau khi hoàn tất batch hiện tại.',
      });
    }
    return { stopping: true, status: this.state.status };
  }

  exportHistory(format = 'json', { shopUrl = null, scope = 'shop' } = {}) {
    const store = this.loadHistoryStore();
    const targetShopUrl = scope === 'all' ? null : (shopUrl ? normalizeHaravanFilesUrl(shopUrl) : null);
    return formatHistoryExport(store, format, { shopUrl: targetShopUrl, scope });
  }

  async startUpload(options = {}) {
    if (this.activeUploadPromise) {
      throw new Error('Đang có một tiến trình upload chạy. Hãy chờ hoàn tất hoặc bấm Dừng.');
    }
    if (this.loginContext || this.loginProcess) {
      throw new Error('Cửa sổ đăng nhập Haravan đang mở. Hãy đóng cửa sổ trình duyệt đó trước khi bắt đầu upload.');
    }

    const shopUrl = normalizeHaravanFilesUrl(options.shopUrl);
    const shopOrigin = getShopOriginKey(shopUrl);
    const batchSize = Math.max(1, Math.min(50, Number.parseInt(options.batchSize ?? DEFAULT_BATCH_SIZE, 10) || DEFAULT_BATCH_SIZE));
    const skipUploaded = options.skipUploaded !== false;
    const autoRetry = Boolean(options.autoRetry);
    const headless = Boolean(options.headless);
    const retryFailedOnly = Boolean(options.retryFailedOnly);
    const previousRunStartedAt = this.lastRunStartedAt;

    let folderPath = '';
    let queueFiles = [];
    let skippedCount = 0;
    let totalFound = 0;
    let duplicateNames = [];

    const historyStore = this.loadHistoryStore();
    const shopFiles = getShopHistoryFiles(historyStore, shopUrl);
    const shopSummary = getHistoryStoreSummary(historyStore);
    const siteMeta = this.sitesStore?.findByShopUrl?.(shopUrl) || null;
    const shopCdnShopId = shopSummary.byShop[shopOrigin]?.cdnShopId || siteMeta?.cdn_shop_id || null;

    if (retryFailedOnly) {
      const previousFailed = Array.isArray(this.state.failedFiles) ? this.state.failedFiles : [];
      if (!previousFailed.length) {
        throw new Error('Không có file lỗi nào từ lần chạy trước để tải lại.');
      }
      folderPath = this.state.folderPath || cleanFolderPath(options.folderPath);
      queueFiles = previousFailed.filter((item) => item?.fullPath && fs.existsSync(item.fullPath));
      if (!queueFiles.length) {
        throw new Error('Các file lỗi trước đó không còn tồn tại trên đĩa.');
      }
      totalFound = queueFiles.length;
    } else {
      const scanned = scanImagesRecursive(options.folderPath);
      folderPath = scanned.rootDir;
      duplicateNames = scanned.duplicateNames;
      totalFound = scanned.files.length;

      if (!totalFound) {
        throw new Error('Không tìm thấy file ảnh hợp lệ (.jpg, .jpeg, .png, .webp, .gif) trong thư mục.');
      }

      for (const file of scanned.files) {
        if (skipUploaded && findHistoryMatchInShop(shopFiles, file.fileName)) {
          skippedCount++;
        } else {
          queueFiles.push(file);
        }
      }
    }

    this.abortFlag = false;
    const nowIso = new Date().toISOString();
    if (!retryFailedOnly) {
      this.lastRunStartedAt = Date.now();
    }
    const totalBatches = Math.ceil(queueFiles.length / batchSize);
    this.state = {
      ...this.createInitialState(),
      status: queueFiles.length ? 'running' : 'completed',
      phase: queueFiles.length ? 'uploading' : null,
      shopUrl,
      shopCdnShopId,
      folderPath,
      batchSize,
      skipUploaded,
      autoRetry,
      headless,
      batchIndex: 0,
      totalBatches,
      total: totalFound,
      pendingTotal: queueFiles.length,
      processedCount: 0,
      uploadedCount: 0,
      verifiedCount: 0,
      retriedSuccessCount: 0,
      failedCount: 0,
      skippedCount,
      percent: queueFiles.length ? 0 : 100,
      startedAt: nowIso,
      finishedAt: queueFiles.length ? null : nowIso,
      failedFiles: [],
      latestLogs: [],
      historyCount: Object.keys(shopFiles).length,
      totalHistoryCount: shopSummary.totalCount,
      historyByShop: shopSummary.byShop,
      unassignedCdnBuckets: shopSummary.unassigned,
    };

    for (const dup of duplicateNames) {
      this.pushLog({
        level: 'warning',
        fileName: dup.fileName,
        message: `Phát hiện ${dup.count} file trùng tên "${dup.fileName}": ${dup.paths.join(', ')}`,
      });
    }

    if (!queueFiles.length) {
      this.pushLog({
        level: 'skip',
        message: `Tất cả ${skippedCount} ảnh đã có trong lịch sử upload của cửa hàng này (${shopOrigin.replace(/^https?:\/\//, '')}). Không có ảnh mới cần tải lên.`,
      });
      return this.getSnapshot();
    }

    this.pushLog({
      level: 'info',
      message: `Bắt đầu upload ${queueFiles.length} ảnh lên ${shopOrigin.replace(/^https?:\/\//, '')}${shopCdnShopId ? ` (CDN ${shopCdnShopId})` : ''} (${totalBatches} batch, ${batchSize} ảnh/batch)${skippedCount ? `, bỏ qua ${skippedCount} ảnh đã tải trên cửa hàng này` : ''}${autoRetry ? ' · Tự đối soát & thử lại khi lỗi mạng' : ''}.`,
    });

    this.activeUploadPromise = this.runUploadJob({
      shopUrl,
      queueFiles,
      batchSize,
      headless,
      historyStore,
      skipUploaded,
      autoRetry,
      retryFailedOnly,
      previousRunStartedAt,
    }).finally(() => {
      this.activeUploadPromise = null;
      this.emitState();
    });

    return this.getSnapshot();
  }

  async waitForLoginIfNeeded(page, shopUrl, headless) {
    if (!isHaravanLoginUrl(page.url())) {
      return true;
    }

    if (headless) {
      const err = new Error('Phiên đăng nhập Haravan đã hết hạn hoặc chưa đăng nhập. Hãy bấm "Đăng nhập Haravan" trước.');
      err.code = 'NEED_LOGIN';
      throw err;
    }

    this.state.status = 'waiting_login';
    this.state.errorCode = 'NEED_LOGIN';
    this.state.errorMessage = 'Cần đăng nhập Haravan trên cửa sổ trình duyệt vừa mở để tiếp tục.';
    this.pushLog({
      level: 'warning',
      message: 'Haravan yêu cầu đăng nhập (NEED_LOGIN). Hãy đăng nhập ngay trên cửa sổ trình duyệt đang mở...',
    });

    const deadline = Date.now() + this.loginWaitTimeoutMs;
    while (Date.now() < deadline) {
      if (this.abortFlag) return false;
      if (page.isClosed()) {
        const err = new Error('Cửa sổ trình duyệt đã bị đóng trước khi đăng nhập xong.');
        err.code = 'NEED_LOGIN';
        throw err;
      }
      if (!isHaravanLoginUrl(page.url())) {
        break;
      }
      await sleep(1000);
    }

    if (isHaravanLoginUrl(page.url())) {
      const err = new Error('Hết thời gian chờ đăng nhập Haravan. Vui lòng thử lại.');
      err.code = 'NEED_LOGIN';
      throw err;
    }

    if (!page.url().includes('/admin/settings/files')) {
      await page.goto(shopUrl, { waitUntil: 'domcontentloaded' });
    }

    this.state.status = 'running';
    this.state.errorCode = null;
    this.state.errorMessage = null;
    this.pushLog({
      level: 'success',
      message: 'Đã đăng nhập Haravan thành công. Tiếp tục tải ảnh lên...',
    });
    return true;
  }

  attachHaravanDiscovery(page, shopOrigin) {
    const discovery = {
      listEndpointUrl: null,
      hasConfirmedRecords: false,
      cdnPrefix: null,
    };

    const onResponse = async (response) => {
      try {
        const url = response.url?.() || '';
        const req = response.request?.();
        const method = req?.method?.() || '';
        if (method !== 'GET' || !response.ok?.()) return;
        if (shopOrigin && !url.startsWith(shopOrigin)) return;
        const lower = url.toLowerCase();
        if (lower.includes('/upload')) return;
        if (!lower.includes('/files') && !lower.includes('/storage') && !lower.includes('/media')) return;

        const headers = typeof response.headers === 'function' ? response.headers() : null;
        const contentType = headers ? String(headers['content-type'] || headers['Content-Type'] || '').toLowerCase() : '';
        if (contentType && !contentType.includes('json')) return;

        const json = await withPromiseTimeout(response.json(), 8000, 'Discovery JSON timeout');
        const records = extractFileRecordsFromJson(json);
        if (records.length > 0) {
          discovery.listEndpointUrl = url;
          discovery.hasConfirmedRecords = true;
          if (!discovery.cdnPrefix) {
            discovery.cdnPrefix = extractCdnPrefix(records[0].url);
          }
        } else if (!discovery.hasConfirmedRecords && lower.includes('/admin/call/com_api/files/')) {
          discovery.listEndpointUrl = url;
        }
      } catch {
        // Ignore non-JSON or closed page errors during passive discovery
      }
    };

    page.on('response', onResponse);
    return {
      discovery,
      detach: () => page.off('response', onResponse),
    };
  }

  async fetchListJsonFromPage(page, targetUrl) {
    if (!targetUrl || page.isClosed?.()) return null;

    if (typeof page.evaluate === 'function') {
      try {
        const res = await withPromiseTimeout(
          page.evaluate(async (url) => {
            const response = await fetch(url, {
              method: 'GET',
              credentials: 'include',
              cache: 'no-store',
              headers: { Accept: 'application/json' },
            });
            if (!response.ok) {
              return { ok: false, status: response.status, json: null };
            }
            const text = await response.text();
            try {
              return { ok: true, status: response.status, json: JSON.parse(text) };
            } catch {
              return { ok: false, status: response.status, json: null };
            }
          }, targetUrl),
          15000,
          'Timeout querying Haravan list API',
        );
        if (res?.ok && res.json) return res.json;
      } catch {
        // Fall through to page.request if available
      }
    }

    if (typeof page.request?.get === 'function') {
      try {
        const res = await page.request.get(targetUrl, {
          timeout: 15000,
          headers: { Accept: 'application/json' },
        });
        if (res?.ok?.()) {
          return await res.json();
        }
      } catch {
        // Ignore
      }
    }

    return null;
  }

  async discoverCdnPrefixFromPage(page, discovery) {
    if (discovery.cdnPrefix) return discovery.cdnPrefix;
    if (typeof page.evaluate !== 'function' || page.isClosed?.()) return null;
    try {
      const found = await withPromiseTimeout(
        page.evaluate(() => {
          const regex = /https?:\/\/[^/"'\s]*hstatic\.net\/files\/[^/"'\s]+\/file\//i;
          const nodes = document.querySelectorAll('img[src], a[href], input[value]');
          for (const el of nodes) {
            const val = el.getAttribute('src') || el.getAttribute('href') || el.getAttribute('value') || '';
            const match = val.match(regex);
            if (match) return match[0];
          }
          const html = document.body?.innerHTML?.slice(0, 200000) || '';
          const match = html.match(regex);
          return match ? match[0] : null;
        }),
        5000,
        'DOM CDN prefix scan timeout',
      );
      if (found) {
        discovery.cdnPrefix = found;
        return found;
      }
    } catch {
      // Ignore DOM scan failures
    }
    return null;
  }

  async verifyViaCdnHead(file, cdnPrefix, { minTimestampMs = null, requireFreshTimestamp = false } = {}) {
    if (!cdnPrefix || !file?.fileName || typeof this.fetchImpl !== 'function') return null;

    const cleanUrl = `${cdnPrefix}${encodeURIComponent(file.fileName)}`;
    const probeUrl = `${cleanUrl}?_verify=${Date.now()}`;

    try {
      const fetchOptions = {
        method: 'HEAD',
        cache: 'no-store',
      };
      if (typeof AbortSignal?.timeout === 'function') {
        fetchOptions.signal = AbortSignal.timeout(10000);
      }
      const res = await this.fetchImpl(probeUrl, fetchOptions);
      if (!res || !res.ok) return null;

      const contentType = String(res.headers?.get?.('content-type') || '').toLowerCase();
      if (contentType && (contentType.startsWith('text/') || contentType.includes('html') || contentType.includes('xml'))) {
        return null;
      }

      const lastModified = res.headers?.get?.('last-modified') || null;
      const contentLengthHeader = res.headers?.get?.('content-length') || null;
      const contentLength = contentLengthHeader ? Number.parseInt(contentLengthHeader, 10) : Number.NaN;
      const lastModifiedMs = lastModified ? Date.parse(lastModified) : Number.NaN;
      const hasValidTime = Number.isFinite(lastModifiedMs);

      if (minTimestampMs !== null) {
        if (hasValidTime) {
          if (lastModifiedMs < minTimestampMs) {
            return null;
          }
        } else if (requireFreshTimestamp) {
          return null;
        } else if (Number.isFinite(contentLength) && file.size > 0) {
          if (contentLength !== Number(file.size)) {
            return null;
          }
        } else {
          return null;
        }
      }

      return {
        id: null,
        fileName: file.fileName,
        url: cleanUrl,
        size: Number.isFinite(contentLength) ? contentLength : (file.size || null),
        createdDate: hasValidTime ? new Date(lastModifiedMs).toISOString() : new Date().toISOString(),
      };
    } catch {
      return null;
    }
  }

  async verifyUncertainFiles(
    page,
    uncertainItems,
    {
      shopOrigin,
      discovery,
      minTimestampMs = null,
      requireFreshTimestamp = false,
      desiredLimit = 50,
      waitGrace = true,
    } = {},
  ) {
    if (!uncertainItems.length) {
      return { verified: [], missing: [] };
    }

    const verified = [];
    let missing = [...uncertainItems];

    if (waitGrace && this.gracePeriodMs > 0) {
      await this.sleepInterruptible(this.gracePeriodMs);
    }

    const maxAttempts = Math.max(1, this.verifyAttempts);

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (this.abortFlag || !missing.length) break;

      // Custom verifier hook (primarily for tests / extensions)
      if (typeof this.customVerifyOnServer === 'function') {
        try {
          const records = await this.customVerifyOnServer(
            missing.map((m) => m.file),
            { page, shopOrigin, attempt, minTimestampMs, requireFreshTimestamp },
          );
          if (Array.isArray(records) && records.length) {
            const nextMissing = [];
            for (const entry of missing) {
              const matched = matchServerFileRecord(entry.file, records, { minTimestampMs, requireFreshTimestamp });
              if (matched) {
                if (!discovery.cdnPrefix) discovery.cdnPrefix = extractCdnPrefix(matched.url);
                verified.push({ file: entry.file, record: matched, method: 'admin_api' });
              } else {
                nextMissing.push(entry);
              }
            }
            missing = nextMissing;
          }
        } catch {
          // Ignore custom verifier error and continue fallback
        }
      }

      // Strategy A: Query Haravan Admin file list API in active browser session
      if (missing.length > 0 && !this.abortFlag) {
        const listUrls = buildListApiUrls(discovery.listEndpointUrl, shopOrigin, {
          desiredLimit: Math.max(50, desiredLimit),
        });
        let collectedRecords = [];

        for (const candidateUrl of listUrls) {
          if (this.abortFlag) break;
          const json = await this.fetchListJsonFromPage(page, candidateUrl);
          if (!json) continue;
          const records = extractFileRecordsFromJson(json);
          if (records.length > 0) {
            collectedRecords = records;
            if (!discovery.hasConfirmedRecords) {
              discovery.listEndpointUrl = candidateUrl;
              discovery.hasConfirmedRecords = true;
            }
            if (!discovery.cdnPrefix) {
              discovery.cdnPrefix = extractCdnPrefix(records[0].url);
            }
            break;
          }
        }

        if (collectedRecords.length > 0) {
          const nextMissing = [];
          for (const entry of missing) {
            const matched = matchServerFileRecord(entry.file, collectedRecords, { minTimestampMs, requireFreshTimestamp });
            if (matched) {
              verified.push({ file: entry.file, record: matched, method: 'admin_api' });
            } else {
              nextMissing.push(entry);
            }
          }
          missing = nextMissing;
        }

        // Targeted search fallback on Admin API if some files were pushed off page 1
        if (missing.length > 0 && missing.length <= 10 && discovery.listEndpointUrl && !this.abortFlag) {
          const nextMissing = [];
          for (const entry of missing) {
            if (this.abortFlag) {
              nextMissing.push(entry);
              continue;
            }
            const searchUrls = buildListApiUrls(discovery.listEndpointUrl, shopOrigin, {
              desiredLimit: 20,
              searchKeyword: entry.file.fileName,
            });
            let matched = null;
            for (const searchUrl of searchUrls) {
              const json = await this.fetchListJsonFromPage(page, searchUrl);
              if (!json) continue;
              const records = extractFileRecordsFromJson(json);
              matched = matchServerFileRecord(entry.file, records, { minTimestampMs, requireFreshTimestamp });
              if (matched) break;
            }
            if (matched) {
              verified.push({ file: entry.file, record: matched, method: 'admin_api' });
            } else {
              nextMissing.push(entry);
            }
          }
          missing = nextMissing;
        }
      }

      // Strategy B: Fallback CDN HEAD verification for remaining uncertain files
      if (missing.length > 0 && !this.abortFlag) {
        const cdnPrefix = await this.discoverCdnPrefixFromPage(page, discovery);
        if (cdnPrefix) {
          const nextMissing = [];
          for (const entry of missing) {
            if (this.abortFlag) {
              nextMissing.push(entry);
              continue;
            }
            const record = await this.verifyViaCdnHead(entry.file, cdnPrefix, {
              minTimestampMs,
              requireFreshTimestamp,
            });
            if (record) {
              verified.push({ file: entry.file, record, method: 'cdn_head' });
            } else {
              nextMissing.push(entry);
            }
          }
          missing = nextMissing;
        }
      }

      if (!missing.length) break;
      if (attempt < maxAttempts && !this.abortFlag && this.verifyDelayMs > 0) {
        await this.sleepInterruptible(this.verifyDelayMs);
      }
    }

    return { verified, missing };
  }

  async waitForNetworkRecovery(page, shopUrl) {
    if (this.abortFlag || this.networkCheckRetries <= 0) return false;

    this.state.phase = 'waiting_network';
    this.pushLog({
      level: 'warning',
      message: 'Phát hiện gián đoạn kết nối tới Haravan. Đang kiểm tra và chờ mạng ổn định lại...',
    });

    for (let i = 1; i <= this.networkCheckRetries; i++) {
      if (this.abortFlag || page.isClosed?.()) return false;

      let reachable = false;
      if (typeof page.evaluate === 'function') {
        try {
          reachable = await withPromiseTimeout(
            page.evaluate(async (url) => {
              const res = await fetch(url, {
                method: 'HEAD',
                credentials: 'include',
                cache: 'no-store',
              });
              return res.status > 0 && res.status < 500;
            }, shopUrl),
            8000,
            'Network check timeout',
          );
        } catch {
          reachable = false;
        }
      } else if (typeof this.fetchImpl === 'function') {
        try {
          const fetchOptions = { method: 'HEAD', cache: 'no-store' };
          if (typeof AbortSignal?.timeout === 'function') {
            fetchOptions.signal = AbortSignal.timeout(8000);
          }
          const res = await this.fetchImpl(shopUrl, fetchOptions);
          reachable = Boolean(res && res.status > 0 && res.status < 500);
        } catch {
          reachable = false;
        }
      } else {
        return true;
      }

      if (reachable) {
        this.pushLog({
          level: 'info',
          message: 'Kết nối tới Haravan đã ổn định lại. Tiếp tục xử lý...',
        });
        return true;
      }

      if (i < this.networkCheckRetries) {
        await this.sleepInterruptible(this.networkCheckIntervalMs);
      }
    }

    this.pushLog({
      level: 'warning',
      message: 'Kết nối Haravan vẫn chưa ổn định sau thời gian chờ. Hệ thống sẽ thử tiếp tục thận trọng.',
    });
    return false;
  }

  bindDetectedCdnShopId(historyStore, shopUrl, cdnShopId) {
    if (!shopUrl || !cdnShopId) return { claimedCount: 0, changed: false };
    const cleanId = String(cdnShopId).trim();
    if (!cleanId) return { claimedCount: 0, changed: false };

    this.state.shopCdnShopId = cleanId;
    if (typeof this.sitesStore?.bindCdnShopId === 'function') {
      try {
        this.sitesStore.bindCdnShopId(shopUrl, cleanId);
      } catch {
        // Ignore site store conflict
      }
    }
    return claimCdnBucketForShop(historyStore, shopUrl, cleanId);
  }

  recordUploadedFile(historyStore, shopUrl, discovery, file, record, {
    level = 'success',
    message = 'Tải lên thành công',
    verified = false,
    retried = false,
  } = {}) {
    const resolvedName = file?.fileName || record?.fileName || 'unknown';
    if (!discovery.cdnPrefix && record?.url) {
      discovery.cdnPrefix = extractCdnPrefix(record.url);
    }

    const recordCdnShopId = extractCdnShopId(record?.url);
    if (recordCdnShopId) {
      this.bindDetectedCdnShopId(historyStore, shopUrl, recordCdnShopId);
    }

    const bucket = ensureShopBucket(historyStore, shopUrl, recordCdnShopId || this.state.shopCdnShopId);
    bucket.files[resolvedName] = {
      uploadedAt: record?.createdDate || new Date().toISOString(),
      url: record.url,
      id: record?.id ?? null,
      relativePath: file?.relativePath || resolvedName,
    };

    this.state.uploadedCount++;
    this.state.processedCount++;
    if (verified) this.state.verifiedCount++;
    if (retried) this.state.retriedSuccessCount++;

    this.pushLog({
      level,
      fileName: resolvedName,
      relativePath: file?.relativePath || null,
      url: record.url,
      message,
    });
  }

  recordFailedFile(file, errorMessage) {
    const alreadyRecorded = this.state.failedFiles.some((f) => f.fullPath === file.fullPath);
    if (alreadyRecorded) return;
    this.state.failedFiles.push(file);
    this.state.failedCount++;
    this.state.processedCount++;
    this.pushLog({
      level: 'error',
      fileName: file.fileName,
      relativePath: file.relativePath,
      message: errorMessage || 'Upload thất bại',
    });
  }

  flushHistoryAndProgress(historyStore, shopUrl, historyDirty) {
    if (historyDirty) {
      saveUploadHistoryStore(this.historyPath, historyStore);
    }
    const summary = getHistoryStoreSummary(historyStore);
    const shopOrigin = getShopOriginKey(shopUrl);
    this.state.historyCount = summary.byShop[shopOrigin]?.count || 0;
    this.state.totalHistoryCount = summary.totalCount;
    this.state.historyByShop = summary.byShop;
    this.state.unassignedCdnBuckets = summary.unassigned;
    this.state.percent = Math.min(
      100,
      Math.round((this.state.processedCount / Math.max(1, this.state.pendingTotal)) * 100),
    );
    this.emitState();
  }

  async runUploadJob({
    shopUrl,
    queueFiles,
    batchSize,
    headless,
    historyStore,
    skipUploaded = true,
    autoRetry = false,
    retryFailedOnly = false,
    previousRunStartedAt = null,
  }) {
    let context = null;
    let detachDiscovery = null;
    let activeHistoryStore = historyStore;
    const shopOrigin = new URL(shopUrl).origin;
    const siteMeta = this.sitesStore?.findByShopUrl?.(shopUrl) || null;
    const shopName = siteMeta?.name || shopOrigin.replace(/^https?:\/\//i, '');
    const sheetsEnabled = Boolean(this.sheetsSync?.isEnabled?.());
    const sheetsCfg = sheetsEnabled ? this.sheetsSync.getConfig() : null;

    const pushBatchToSheets = async (rows) => {
      if (!sheetsEnabled || !sheetsCfg?.autoPushBatch || !rows.length) return;
      try {
        const res = await this.sheetsSync.pushBatchRows({
          shopUrl,
          shopName,
          cdnShopId: this.state.shopCdnShopId || siteMeta?.cdn_shop_id || '',
          rows,
        });
        if (res?.queued) {
          this.pushLog({
            level: 'warning',
            message: `Tạm chưa đồng bộ ${rows.length} dòng lên Google Sheets (đã đưa vào hàng đợi offline): ${res.error || 'Lỗi mạng'}`,
          });
        } else if (res?.ok && this.sheetsSync.loadPendingQueue().length > 0) {
          await this.sheetsSync.flushPendingQueue();
        }
      } catch {
        // Never interrupt Haravan uploads due to Sheets sync issues
      }
    };

    try {
      let activeQueue = [...queueFiles];

      // 2-Way Google Sheets Sync: Pull latest history from Sheet before launching browser so other PCs' uploads are skipped
      if (sheetsEnabled && sheetsCfg?.autoPullBeforeUpload && !retryFailedOnly && !this.abortFlag) {
        this.state.phase = 'syncing_sheets';
        this.pushLog({
          level: 'info',
          message: `Đang kéo lịch sử mới nhất từ Google Sheets cho "${shopName}"...`,
        });
        try {
          const pullRes = await this.sheetsSync.pullHistoryIntoStore({
            historyPath: this.historyPath,
            sitesStore: this.sitesStore,
            shopUrl,
            shopName,
            cdnShopId: this.state.shopCdnShopId || siteMeta?.cdn_shop_id || '',
            scope: 'shop',
          });
          activeHistoryStore = this.loadHistoryStore();
          if (skipUploaded) {
            const refreshedShopFiles = getShopHistoryFiles(activeHistoryStore, shopUrl);
            let skippedFromSheet = 0;
            const filtered = [];
            for (const file of activeQueue) {
              if (findHistoryMatchInShop(refreshedShopFiles, file.fileName)) {
                skippedFromSheet++;
              } else {
                filtered.push(file);
              }
            }
            if (skippedFromSheet > 0) {
              activeQueue = filtered;
              this.state.skippedCount += skippedFromSheet;
              this.state.pendingTotal = activeQueue.length;
              this.state.totalBatches = Math.ceil(activeQueue.length / batchSize);
              this.pushLog({
                level: 'skip',
                message: `Google Sheets: đã đồng bộ +${pullRes.addedCount} ảnh mới và bỏ qua thêm ${skippedFromSheet} ảnh máy khác đã tải lên "${shopName}".`,
              });
            } else if (pullRes.addedCount > 0) {
              this.pushLog({
                level: 'info',
                message: `Google Sheets: đã đồng bộ +${pullRes.addedCount} ảnh mới vào lịch sử cục bộ của "${shopName}".`,
              });
            }
          }
          this.flushHistoryAndProgress(activeHistoryStore, shopUrl, false);

          if (!activeQueue.length) {
            this.state.percent = 100;
            this.state.phase = null;
            this.state.status = 'completed';
            this.state.finishedAt = new Date().toISOString();
            this.pushLog({
              level: 'skip',
              message: `Tất cả ảnh đã có trên Google Sheets cho "${shopName}". Không cần tải lên thêm.`,
            });
            return;
          }
        } catch (err) {
          this.pushLog({
            level: 'warning',
            message: `Không kéo được lịch sử từ Google Sheets (${err instanceof Error ? err.message : String(err)}). Tiếp tục dùng lịch sử cục bộ.`,
          });
        }
      }

      fs.mkdirSync(this.profileDir, { recursive: true });
      const launchOptions = {
        headless,
        viewport: headless ? { width: 1366, height: 900 } : null,
      };
      if (this.systemBrowser?.channel) {
        launchOptions.channel = this.systemBrowser.channel;
      }
      context = await this.launchContext(this.profileDir, launchOptions);

      const page = context.pages()[0] || await context.newPage();
      const discoveryHandle = this.attachHaravanDiscovery(page, shopOrigin);
      const { discovery } = discoveryHandle;
      detachDiscovery = discoveryHandle.detach;

      // Seed discovery with already known CDN shop ID for THIS shop if available
      const knownCdnShopId = this.state.shopCdnShopId || this.sitesStore?.findByShopUrl?.(shopUrl)?.cdn_shop_id || null;
      if (knownCdnShopId && !discovery.cdnPrefix) {
        discovery.cdnPrefix = `https://cdn.hstatic.net/files/${knownCdnShopId}/file/`;
      }

      await page.goto(shopUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await sleep(1200);

      const loggedIn = await this.waitForLoginIfNeeded(page, shopUrl, headless);
      if (!loggedIn) {
        this.state.status = 'stopped';
        this.state.phase = null;
        this.state.finishedAt = new Date().toISOString();
        this.pushLog({ level: 'warning', message: 'Đã dừng tiến trình theo yêu cầu.' });
        return;
      }

      const fileInput = page.locator('input[type="file"]').first();
      await fileInput.waitFor({ state: 'attached', timeout: 30000 });

      // Auto-detect this shop's CDN ID from Haravan Files page / API and claim any legacy history belonging to this shop
      const detectedPrefix = discovery.cdnPrefix || await this.discoverCdnPrefixFromPage(page, discovery);
      const detectedCdnShopId = extractCdnShopId(detectedPrefix) || knownCdnShopId;
      if (detectedCdnShopId) {
        const claimRes = this.bindDetectedCdnShopId(activeHistoryStore, shopUrl, detectedCdnShopId);
        if (claimRes.changed) {
          saveUploadHistoryStore(this.historyPath, activeHistoryStore);
        }
        if (claimRes.claimedCount > 0) {
          this.pushLog({
            level: 'info',
            message: `Đã tự động nhận diện mã CDN ${detectedCdnShopId} và ghép ${claimRes.claimedCount} ảnh lịch sử vào đúng cửa hàng này.`,
          });
          if (!retryFailedOnly && skipUploaded) {
            const refreshedShopFiles = getShopHistoryFiles(activeHistoryStore, shopUrl);
            let newlySkipped = 0;
            const filteredQueue = [];
            for (const file of activeQueue) {
              if (findHistoryMatchInShop(refreshedShopFiles, file.fileName)) {
                newlySkipped++;
              } else {
                filteredQueue.push(file);
              }
            }
            if (newlySkipped > 0) {
              activeQueue = filteredQueue;
              this.state.skippedCount += newlySkipped;
              this.state.pendingTotal = activeQueue.length;
              this.state.totalBatches = Math.ceil(activeQueue.length / batchSize);
              this.pushLog({
                level: 'skip',
                message: `Bỏ qua thêm ${newlySkipped} ảnh đã có trong lịch sử của cửa hàng này (CDN ${detectedCdnShopId}). Còn ${activeQueue.length} ảnh cần tải lên.`,
              });
            }
          }
          this.flushHistoryAndProgress(activeHistoryStore, shopUrl, false);
        }
      }

      // Layer 3 protection: before retrying previously failed files, verify if they already landed on Haravan
      if (retryFailedOnly && activeQueue.length > 0 && !this.abortFlag) {
        this.state.phase = 'verifying';
        this.pushLog({
          level: 'info',
          message: `Đang đối soát ${activeQueue.length} file lỗi trên máy chủ Haravan trước khi tải lại để tránh upload trùng...`,
        });

        const baseTime = previousRunStartedAt ?? (Date.now() - 24 * 60 * 60 * 1000);
        const { verified, missing } = await this.verifyUncertainFiles(
          page,
          activeQueue.map((file) => ({ file, error: '' })),
          {
            shopOrigin,
            discovery,
            minTimestampMs: baseTime - this.clockSkewToleranceMs,
            requireFreshTimestamp: !skipUploaded,
            desiredLimit: Math.max(50, activeQueue.length * 2),
            waitGrace: false,
          },
        );

        let preHistoryDirty = false;
        const preSheetRows = [];
        for (const item of verified) {
          const msg = item.method === 'cdn_head'
            ? 'Ảnh đã có trên CDN Haravan từ lần trước — tự động lưu URL, không tải trùng'
            : 'Ảnh đã có trên máy chủ Haravan từ lần trước — tự động lưu URL, không tải trùng';
          this.recordUploadedFile(activeHistoryStore, shopUrl, discovery, item.file, item.record, {
            level: 'verified',
            verified: true,
            message: msg,
          });
          preSheetRows.push({
            fileName: item.file.fileName,
            relativePath: item.file.relativePath,
            url: item.record.url,
            id: item.record.id ?? '',
            uploadedAt: item.record.createdDate || new Date().toISOString(),
            status: 'Đã xác minh',
            note: msg,
            cdnShopId: extractCdnShopId(item.record.url) || this.state.shopCdnShopId || '',
          });
          preHistoryDirty = true;
        }
        this.flushHistoryAndProgress(activeHistoryStore, shopUrl, preHistoryDirty);
        await pushBatchToSheets(preSheetRows);

        activeQueue = missing.map((m) => m.file);
        this.state.totalBatches = Math.ceil(activeQueue.length / batchSize);
        if (verified.length > 0 && activeQueue.length > 0) {
          this.pushLog({
            level: 'info',
            message: `Đã xác minh ${verified.length} ảnh có sẵn trên Haravan. Chỉ cần tải lại ${activeQueue.length} ảnh còn thiếu.`,
          });
        }
      }

      const computeBatchTimeouts = (count) => {
        const idleTimeoutMs = this.batchIdleTimeoutMs;
        const maxTimeoutMs = Math.max(
          idleTimeoutMs,
          this.batchTimeoutMs,
          Math.min(DEFAULT_MAX_BATCH_TIMEOUT_MS, count * 15000),
        );
        return { idleTimeoutMs, maxTimeoutMs };
      };

      for (let i = 0; i < activeQueue.length; i += batchSize) {
        if (this.abortFlag) {
          this.state.status = 'stopped';
          this.state.phase = null;
          this.state.finishedAt = new Date().toISOString();
          this.pushLog({
            level: 'warning',
            message: `Đã dừng an toàn sau batch ${this.state.batchIndex}/${this.state.totalBatches}. Lịch sử đã được lưu.`,
          });
          break;
        }

        const batchIndex = Math.floor(i / batchSize) + 1;
        const batchFiles = activeQueue.slice(i, i + batchSize);
        const batchSheetRows = [];
        this.state.batchIndex = batchIndex;
        this.state.phase = 'uploading';
        this.pushLog({
          level: 'info',
          message: `Đang tải batch ${batchIndex}/${this.state.totalBatches} (${batchFiles.length} ảnh)...`,
        });

        const batchStartedAt = Date.now();
        const batchOutcome = await uploadBatch(page, batchFiles, computeBatchTimeouts(batchFiles.length));
        const { confirmed, definiteFailed, uncertain } = classifyBatchOutcome(batchFiles, batchOutcome);

        let historyDirty = false;
        for (const { file, item } of confirmed) {
          this.recordUploadedFile(activeHistoryStore, shopUrl, discovery, file, item, {
            level: 'success',
            message: 'Tải lên thành công',
          });
          batchSheetRows.push({
            fileName: file?.fileName || item.fileName || 'unknown',
            relativePath: file?.relativePath || item.fileName || 'unknown',
            url: item.url,
            id: item.id ?? '',
            uploadedAt: item.createdDate || new Date().toISOString(),
            status: 'Thành công',
            note: '',
            cdnShopId: extractCdnShopId(item.url) || this.state.shopCdnShopId || '',
          });
          historyDirty = true;
        }

        for (const { file, error } of definiteFailed) {
          this.recordFailedFile(file, error);
          if (sheetsCfg?.pushFailedRows) {
            batchSheetRows.push({
              fileName: file.fileName,
              relativePath: file.relativePath,
              url: '',
              id: '',
              uploadedAt: new Date().toISOString(),
              status: 'Thất bại',
              note: error || 'Upload thất bại',
              cdnShopId: this.state.shopCdnShopId || '',
            });
          }
        }

        this.flushHistoryAndProgress(activeHistoryStore, shopUrl, historyDirty);
        historyDirty = false;

        // Layer 2: Verify uncertain files against Haravan server before treating as failed
        let stillMissing = [];
        let verifiedInBatch = 0;

        if (uncertain.length > 0) {
          this.state.phase = 'verifying';
          this.pushLog({
            level: 'warning',
            message: `Có ${uncertain.length} ảnh chưa nhận được phản hồi xác nhận${batchOutcome.timedOut ? ' (timeout)' : ' (lỗi mạng/phản hồi)'}. Đang đối soát trên máy chủ Haravan...`,
          });

          const verifyResult = await this.verifyUncertainFiles(page, uncertain, {
            shopOrigin,
            discovery,
            minTimestampMs: batchStartedAt - this.clockSkewToleranceMs,
            requireFreshTimestamp: !skipUploaded,
            desiredLimit: Math.max(50, batchFiles.length * 2),
            waitGrace: true,
          });

          for (const item of verifyResult.verified) {
            verifiedInBatch++;
            const note = item.method === 'cdn_head'
              ? 'Mất phản hồi mạng nhưng đã xác minh ảnh tồn tại trên CDN Haravan'
              : 'Mất phản hồi mạng nhưng đã xác minh ảnh đã lên máy chủ Haravan';
            this.recordUploadedFile(activeHistoryStore, shopUrl, discovery, item.file, item.record, {
              level: 'verified',
              verified: true,
              message: note,
            });
            batchSheetRows.push({
              fileName: item.file.fileName,
              relativePath: item.file.relativePath,
              url: item.record.url,
              id: item.record.id ?? '',
              uploadedAt: item.record.createdDate || new Date().toISOString(),
              status: 'Đã xác minh',
              note,
              cdnShopId: extractCdnShopId(item.record.url) || this.state.shopCdnShopId || '',
            });
            historyDirty = true;
          }

          stillMissing = verifyResult.missing;
          this.flushHistoryAndProgress(activeHistoryStore, shopUrl, historyDirty);
          historyDirty = false;

          if (verifiedInBatch > 0 && stillMissing.length === 0) {
            this.pushLog({
              level: 'info',
              message: `Đối soát hoàn tất: cả ${verifiedInBatch}/${uncertain.length} ảnh đều đã lên máy chủ Haravan thành công.`,
            });
          } else if (verifiedInBatch > 0) {
            this.pushLog({
              level: 'info',
              message: `Đối soát hoàn tất: xác minh thành công ${verifiedInBatch}/${uncertain.length} ảnh, còn ${stillMissing.length} ảnh chưa lên server.`,
            });
          }
        }

        // Layer 3: Smart auto-retry with smaller sub-batches & network recovery wait
        if (stillMissing.length > 0 && autoRetry && this.autoRetryMax > 0 && !this.abortFlag) {
          const totalOutage = confirmed.length === 0
            && verifiedInBatch === 0
            && (batchOutcome.networkFailureCount > 0 || batchOutcome.timedOut);

          if (totalOutage) {
            await this.waitForNetworkRecovery(page, shopUrl);
          }

          let pendingRetry = [...stillMissing];

          for (let round = 1; round <= this.autoRetryMax && pendingRetry.length > 0 && !this.abortFlag; round++) {
            const delayMs = this.retryDelaysMs[Math.min(round - 1, this.retryDelaysMs.length - 1)] ?? 5000;
            if (delayMs > 0) {
              this.state.phase = 'retrying';
              this.pushLog({
                level: 'info',
                message: `Chờ ${Math.round(delayMs / 1000)}s trước khi tự động tải lại lần ${round}/${this.autoRetryMax} cho ${pendingRetry.length} ảnh chưa lên server...`,
              });
              await this.sleepInterruptible(delayMs);
              if (this.abortFlag) break;
            }

            const subBatchSize = round === 1
              ? Math.max(1, Math.min(batchSize, this.retrySubBatchSize))
              : Math.max(1, Math.min(2, this.retrySubBatchSize));

            this.state.phase = 'retrying';
            this.pushLog({
              level: 'info',
              message: `Đang tự động tải lại lần ${round}/${this.autoRetryMax} (${pendingRetry.length} ảnh, chia nhỏ ${subBatchSize} ảnh/lần)...`,
            });

            const nextPendingRetry = [];

            for (let j = 0; j < pendingRetry.length; j += subBatchSize) {
              if (this.abortFlag) {
                nextPendingRetry.push(...pendingRetry.slice(j));
                break;
              }

              const subEntries = pendingRetry.slice(j, j + subBatchSize);
              const subFiles = subEntries.map((entry) => entry.file);
              const retryStartedAt = Date.now();
              const retryOutcome = await uploadBatch(page, subFiles, computeBatchTimeouts(subFiles.length));
              const retryClassified = classifyBatchOutcome(subFiles, retryOutcome);

              let subDirty = false;
              for (const { file, item } of retryClassified.confirmed) {
                const note = `Tải lại tự động thành công (lần ${round})`;
                this.recordUploadedFile(activeHistoryStore, shopUrl, discovery, file, item, {
                  level: 'success',
                  retried: true,
                  message: note,
                });
                batchSheetRows.push({
                  fileName: file?.fileName || item.fileName || 'unknown',
                  relativePath: file?.relativePath || item.fileName || 'unknown',
                  url: item.url,
                  id: item.id ?? '',
                  uploadedAt: item.createdDate || new Date().toISOString(),
                  status: 'Thành công',
                  note,
                  cdnShopId: extractCdnShopId(item.url) || this.state.shopCdnShopId || '',
                });
                subDirty = true;
              }

              for (const { file, error } of retryClassified.definiteFailed) {
                this.recordFailedFile(file, error);
                if (sheetsCfg?.pushFailedRows) {
                  batchSheetRows.push({
                    fileName: file.fileName,
                    relativePath: file.relativePath,
                    url: '',
                    id: '',
                    uploadedAt: new Date().toISOString(),
                    status: 'Thất bại',
                    note: error || 'Upload thất bại',
                    cdnShopId: this.state.shopCdnShopId || '',
                  });
                }
              }

              this.flushHistoryAndProgress(activeHistoryStore, shopUrl, subDirty);
              subDirty = false;

              if (retryClassified.uncertain.length > 0) {
                this.state.phase = 'verifying';
                const subVerify = await this.verifyUncertainFiles(page, retryClassified.uncertain, {
                  shopOrigin,
                  discovery,
                  minTimestampMs: retryStartedAt - this.clockSkewToleranceMs,
                  requireFreshTimestamp: !skipUploaded,
                  desiredLimit: Math.max(50, subFiles.length * 2),
                  waitGrace: true,
                });

                for (const item of subVerify.verified) {
                  const note = item.method === 'cdn_head'
                    ? `Tải lại lần ${round}: mất phản hồi nhưng đã xác minh ảnh có trên CDN Haravan`
                    : `Tải lại lần ${round}: mất phản hồi nhưng đã xác minh ảnh đã lên máy chủ Haravan`;
                  this.recordUploadedFile(activeHistoryStore, shopUrl, discovery, item.file, item.record, {
                    level: 'verified',
                    verified: true,
                    retried: true,
                    message: note,
                  });
                  batchSheetRows.push({
                    fileName: item.file.fileName,
                    relativePath: item.file.relativePath,
                    url: item.record.url,
                    id: item.record.id ?? '',
                    uploadedAt: item.record.createdDate || new Date().toISOString(),
                    status: 'Đã xác minh',
                    note,
                    cdnShopId: extractCdnShopId(item.record.url) || this.state.shopCdnShopId || '',
                  });
                  subDirty = true;
                }

                this.flushHistoryAndProgress(activeHistoryStore, shopUrl, subDirty);
                nextPendingRetry.push(...subVerify.missing);
              }
            }

            pendingRetry = nextPendingRetry;
          }

          stillMissing = pendingRetry;
        }

        // Any file still missing after quick verification (and optional auto-retries) is recorded & skipped without blocking next batch
        for (const { file, error } of stillMissing) {
          const finalMsg = autoRetry && this.autoRetryMax > 0
            ? `Đã đối soát Haravan & thử lại ${this.autoRetryMax} lần nhưng không thành công (${error})`
            : `Đã đối soát nhanh nhưng chưa thấy trên server — bỏ qua, không tải lại (${error})`;
          this.recordFailedFile(file, finalMsg);
          if (sheetsCfg?.pushFailedRows) {
            batchSheetRows.push({
              fileName: file.fileName,
              relativePath: file.relativePath,
              url: '',
              id: '',
              uploadedAt: new Date().toISOString(),
              status: 'Thất bại',
              note: finalMsg,
              cdnShopId: this.state.shopCdnShopId || '',
            });
          }
        }

        this.flushHistoryAndProgress(activeHistoryStore, shopUrl, historyDirty);
        await pushBatchToSheets(batchSheetRows);

        const hasMoreBatches = i + batchSize < activeQueue.length;
        if (hasMoreBatches && !this.abortFlag && this.batchDelayMs > 0) {
          await this.sleepInterruptible(this.batchDelayMs);
        }
      }

      if (this.state.status !== 'stopped') {
        this.state.percent = 100;
        this.state.phase = null;
        this.state.status = this.abortFlag ? 'stopped' : 'completed';
        this.state.finishedAt = new Date().toISOString();
        const summaryParts = [
          `Thành công: ${this.state.uploadedCount}`,
          ...(this.state.verifiedCount > 0 ? [`Xác minh lại từ server: ${this.state.verifiedCount}`] : []),
          ...(this.state.retriedSuccessCount > 0 ? [`Tự thử lại thành công: ${this.state.retriedSuccessCount}`] : []),
          `Thất bại: ${this.state.failedCount}`,
          `Bỏ qua: ${this.state.skippedCount}`,
        ];
        this.pushLog({
          level: this.state.failedCount > 0 ? 'warning' : 'success',
          message: `Hoàn tất! ${summaryParts.join(', ')}.`,
        });
      }

      if (sheetsEnabled && sheetsCfg?.autoPushBatch) {
        await this.sheetsSync.pushRunSummary({
          startedAt: this.state.startedAt,
          finishedAt: this.state.finishedAt,
          shopName,
          shopUrl,
          shopOrigin,
          cdnShopId: this.state.shopCdnShopId || siteMeta?.cdn_shop_id || '',
          status: this.state.status,
          total: this.state.total,
          uploadedCount: this.state.uploadedCount,
          verifiedCount: this.state.verifiedCount,
          retriedSuccessCount: this.state.retriedSuccessCount,
          failedCount: this.state.failedCount,
          skippedCount: this.state.skippedCount,
          folderPath: this.state.folderPath,
        });
      }
    } catch (err) {
      this.state.status = 'error';
      this.state.phase = null;
      this.state.errorCode = err?.code || 'UPLOAD_ERROR';
      this.state.errorMessage = err instanceof Error ? err.message : String(err);
      this.state.finishedAt = new Date().toISOString();
      this.pushLog({
        level: 'error',
        message: this.state.errorMessage,
      });
    } finally {
      if (detachDiscovery) {
        try {
          detachDiscovery();
        } catch {
          // Ignore detach errors
        }
      }
      if (context) {
        try {
          await context.close();
        } catch {
          // Ignore close errors
        }
      }
      this.emitState();
    }
  }
}

export const defaultHaravanUploader = new HaravanUploaderService();
