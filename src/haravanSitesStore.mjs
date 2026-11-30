import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_HARAVAN_FILES_URL, normalizeHaravanFilesUrl } from './haravanUploader.mjs';

const DEFAULT_SITES = [
  {
    id: 'default-minhtriet',
    name: 'Minh Triết',
    url: DEFAULT_HARAVAN_FILES_URL,
    is_default: true,
    created_at: '2026-01-01T00:00:00.000Z',
  },
];

function sanitizeName(value) {
  const cleaned = typeof value === 'string' ? value.trim().replace(/\s+/g, ' ').slice(0, 80) : '';
  if (!cleaned) {
    throw new Error('Vui lòng nhập tên trang Haravan.');
  }
  return cleaned;
}

function sanitizeCdnShopId(value) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const raw = String(value).trim();
  if (!raw) return null;
  const urlMatch = raw.match(/\/files\/(\d+)\/file/i);
  const candidate = urlMatch ? urlMatch[1] : raw;
  if (!/^\d{4,20}$/.test(candidate)) {
    throw new Error('Mã CDN cửa hàng không hợp lệ (chỉ gồm chữ số, ví dụ: 1000033760 hoặc dán link CDN của shop).');
  }
  return candidate;
}

function getShopOrigin(rawUrl) {
  try {
    return new URL(normalizeHaravanFilesUrl(rawUrl)).origin.toLowerCase();
  } catch {
    return '';
  }
}

export class HaravanSitesStore {
  constructor(options = {}) {
    const cwd = options.cwd || process.cwd();
    this.filePath = options.filePath || path.join(cwd, 'haravan-sites.json');
  }

  readAll() {
    try {
      if (!fs.existsSync(this.filePath)) {
        return DEFAULT_SITES.map((site) => ({ ...site }));
      }
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      if (!Array.isArray(parsed) || !parsed.length) {
        return DEFAULT_SITES.map((site) => ({ ...site }));
      }
      return parsed;
    } catch {
      return DEFAULT_SITES.map((site) => ({ ...site }));
    }
  }

  writeAll(sites) {
    const dir = path.dirname(this.filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const serialized = JSON.stringify(sites, null, 2);
    const tmpPath = `${this.filePath}.tmp`;
    try {
      fs.writeFileSync(tmpPath, serialized, 'utf8');
      fs.renameSync(tmpPath, this.filePath);
    } catch {
      fs.writeFileSync(this.filePath, serialized, 'utf8');
    }
  }

  list() {
    const sites = this.readAll();
    if (!sites.some((s) => s.is_default) && sites.length > 0) {
      sites[0].is_default = true;
    }
    return sites;
  }

  create({ name, url, isDefault = false, cdnShopId } = {}) {
    const cleanName = sanitizeName(name);
    const normalizedUrl = normalizeHaravanFilesUrl(url);
    const cleanCdnShopId = sanitizeCdnShopId(cdnShopId) ?? null;
    const sites = this.list();

    if (sites.some((item) => item.url.toLowerCase() === normalizedUrl.toLowerCase())) {
      throw new Error('URL trang Haravan này đã tồn tại trong danh sách.');
    }
    if (cleanCdnShopId && sites.some((item) => item.cdn_shop_id && item.cdn_shop_id === cleanCdnShopId)) {
      throw new Error(`Mã CDN ${cleanCdnShopId} đã được gán cho một cửa hàng khác.`);
    }

    const shouldBeDefault = Boolean(isDefault) || sites.length === 0;
    const nextSites = shouldBeDefault
      ? sites.map((item) => ({ ...item, is_default: false }))
      : [...sites];

    const created = {
      id: crypto.randomUUID(),
      name: cleanName,
      url: normalizedUrl,
      cdn_shop_id: cleanCdnShopId,
      is_default: shouldBeDefault,
      created_at: new Date().toISOString(),
    };

    nextSites.push(created);
    this.writeAll(nextSites);
    return { site: created, sites: nextSites };
  }

  update(id, { name, url, isDefault, cdnShopId } = {}) {
    const sites = this.list();
    const index = sites.findIndex((item) => item.id === id);
    if (index === -1) {
      throw new Error('Không tìm thấy trang Haravan cần cập nhật.');
    }

    const current = sites[index];
    const cleanName = name !== undefined ? sanitizeName(name) : current.name;
    const normalizedUrl = url !== undefined ? normalizeHaravanFilesUrl(url) : current.url;
    const cleanCdnShopId = cdnShopId !== undefined ? sanitizeCdnShopId(cdnShopId) : (current.cdn_shop_id ?? null);

    if (sites.some((item) => item.id !== id && item.url.toLowerCase() === normalizedUrl.toLowerCase())) {
      throw new Error('URL trang Haravan này đã tồn tại trong danh sách.');
    }
    if (cleanCdnShopId && sites.some((item) => item.id !== id && item.cdn_shop_id === cleanCdnShopId)) {
      throw new Error(`Mã CDN ${cleanCdnShopId} đã được gán cho một cửa hàng khác.`);
    }

    const setDefault = isDefault === true;
    const nextSites = sites.map((item, idx) => {
      if (idx === index) {
        return {
          ...item,
          name: cleanName,
          url: normalizedUrl,
          cdn_shop_id: cleanCdnShopId,
          is_default: isDefault !== undefined ? Boolean(isDefault) : item.is_default,
          updated_at: new Date().toISOString(),
        };
      }
      return setDefault ? { ...item, is_default: false } : item;
    });

    if (!nextSites.some((item) => item.is_default) && nextSites.length > 0) {
      nextSites[0] = { ...nextSites[0], is_default: true };
    }

    this.writeAll(nextSites);
    return { site: nextSites[index], sites: nextSites };
  }

  findByShopUrl(shopUrl) {
    const targetOrigin = getShopOrigin(shopUrl);
    if (!targetOrigin) return null;
    const sites = this.list();
    return sites.find((item) => getShopOrigin(item.url) === targetOrigin) || null;
  }

  bindCdnShopId(shopUrl, cdnShopId) {
    const cleanCdnShopId = sanitizeCdnShopId(cdnShopId);
    if (!cleanCdnShopId) return null;
    const targetOrigin = getShopOrigin(shopUrl);
    if (!targetOrigin) return null;

    const sites = this.list();
    const index = sites.findIndex((item) => getShopOrigin(item.url) === targetOrigin);
    if (index === -1) return null;

    // Never steal a CDN ID already explicitly bound to a different shop
    const conflict = sites.find((item, idx) => idx !== index && item.cdn_shop_id === cleanCdnShopId);
    if (conflict) return sites[index];

    if (sites[index].cdn_shop_id === cleanCdnShopId) {
      return sites[index];
    }

    const nextSites = sites.map((item, idx) => (
      idx === index
        ? { ...item, cdn_shop_id: cleanCdnShopId, updated_at: new Date().toISOString() }
        : item
    ));
    this.writeAll(nextSites);
    return nextSites[index];
  }

  remove(id) {
    const sites = this.list();
    if (sites.length <= 1) {
      throw new Error('Cần giữ lại ít nhất 1 trang Haravan trong danh sách.');
    }
    const nextSites = sites.filter((item) => item.id !== id);
    if (nextSites.length === sites.length) {
      throw new Error('Không tìm thấy trang Haravan cần xóa.');
    }
    if (!nextSites.some((item) => item.is_default) && nextSites.length > 0) {
      nextSites[0] = { ...nextSites[0], is_default: true };
    }
    this.writeAll(nextSites);
    return { sites: nextSites };
  }
}

export const defaultHaravanSitesStore = new HaravanSitesStore();
