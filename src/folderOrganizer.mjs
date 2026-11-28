import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { cleanFolderPath, IMAGE_EXTS } from './haravanUploader.mjs';

export const EXTRA_IMAGE_EXTS = new Set(['.bmp', '.jfif', '.avif', '.tif', '.tiff', '.heic', '.svg']);
export const DEFAULT_MAX_PER_GROUP = 25;
export const DEFAULT_GROUP_PREFIX = 'Phan_';

const MAX_LOGS = 400;
const WINDOWS_INVALID_CHARS_RE = /[<>:"/\\|?*\x00-\x1f]/g;
const WINDOWS_RESERVED_NAMES = new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
  'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9',
]);

export function naturalCompare(a, b) {
  return String(a ?? '').localeCompare(String(b ?? ''), 'vi', { numeric: true, sensitivity: 'base' });
}

export function generateFolderId(relativePath, usedIds = new Set()) {
  const normalized = String(relativePath ?? '')
    .replaceAll('\\', '/')
    .trim()
    .toLowerCase();
  const digest = crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 8).toUpperCase();
  let candidate = `FLD-${digest}`;
  let suffix = 2;
  while (usedIds.has(candidate)) {
    candidate = `FLD-${digest}-${suffix}`;
    suffix += 1;
  }
  usedIds.add(candidate);
  return candidate;
}

export function sanitizeWindowsFolderName(rawName) {
  let cleaned = String(rawName ?? '')
    .trim()
    .replace(WINDOWS_INVALID_CHARS_RE, '-')
    .replace(/\s+/g, ' ')
    .replace(/[. ]+$/, '')
    .trim();

  if (!cleaned) return '';
  if (WINDOWS_RESERVED_NAMES.has(cleaned.toUpperCase())) {
    cleaned = `${cleaned}_folder`;
  }
  if (cleaned.length > 180) {
    cleaned = cleaned.slice(0, 180).replace(/[. ]+$/, '').trim();
  }
  return cleaned;
}

export function validateFolderName(rawName) {
  const trimmed = String(rawName ?? '').trim();
  if (!trimmed) {
    return { valid: false, reason: 'Tên folder không được để trống.', cleaned: '' };
  }
  const cleaned = sanitizeWindowsFolderName(trimmed);
  if (WINDOWS_INVALID_CHARS_RE.test(trimmed)) {
    WINDOWS_INVALID_CHARS_RE.lastIndex = 0;
    return {
      valid: false,
      reason: 'Chứa ký tự không hợp lệ trên Windows (\\ / : * ? " < > |).',
      cleaned,
    };
  }
  WINDOWS_INVALID_CHARS_RE.lastIndex = 0;
  if (/[. ]$/.test(trimmed)) {
    return {
      valid: false,
      reason: 'Tên folder không được kết thúc bằng dấu chấm.',
      cleaned,
    };
  }
  if (WINDOWS_RESERVED_NAMES.has(trimmed.toUpperCase())) {
    return {
      valid: false,
      reason: 'Trùng tên hệ thống Windows (CON, PRN, AUX, NUL...).',
      cleaned,
    };
  }
  if (trimmed.length > 180) {
    return {
      valid: false,
      reason: 'Tên folder quá dài (tối đa 180 ký tự).',
      cleaned,
    };
  }
  return { valid: true, reason: null, cleaned: trimmed };
}

export function isSubPath(parentPath, targetPath) {
  const normParent = path.resolve(parentPath);
  const normTarget = path.resolve(targetPath);
  const compareParent = process.platform === 'win32' ? normParent.toLowerCase() : normParent;
  const compareTarget = process.platform === 'win32' ? normTarget.toLowerCase() : normTarget;
  if (compareParent === compareTarget) return true;
  const rel = path.relative(compareParent, compareTarget);
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

export function suggestOutputDir(sourceDir) {
  const cleaned = cleanFolderPath(sourceDir);
  if (!cleaned) return '';
  const resolved = path.resolve(cleaned);
  const parent = path.dirname(resolved);
  const base = path.basename(resolved);
  if (!base) return path.join(resolved, 'Sorted_Images');
  return path.join(parent, `${base}_Sorted`);
}

function getAllowedExts(includeExtraFormats = false) {
  if (!includeExtraFormats) return IMAGE_EXTS;
  return new Set([...IMAGE_EXTS, ...EXTRA_IMAGE_EXTS]);
}

export function scanParentFolder(sourceDir, options = {}) {
  const cleaned = cleanFolderPath(sourceDir);
  if (!cleaned) {
    throw new Error('Vui lòng nhập hoặc chọn thư mục cha cần quét.');
  }
  const resolvedRoot = path.resolve(cleaned);
  if (!fs.existsSync(resolvedRoot)) {
    throw new Error(`Không tìm thấy thư mục: ${resolvedRoot}`);
  }
  if (!fs.statSync(resolvedRoot).isDirectory()) {
    throw new Error(`Đường dẫn không phải là thư mục: ${resolvedRoot}`);
  }

  const includeExtraFormats = Boolean(options.includeExtraFormats);
  const recursiveInSubfolder = options.recursiveInSubfolder !== false;
  const allowedExts = getAllowedExts(includeExtraFormats);

  const rootEntries = fs.readdirSync(resolvedRoot, { withFileTypes: true });
  const usedIds = new Set();
  const validFolders = [];
  const emptyFolders = [];
  const skippedExtensions = {};
  let rootLooseImagesCount = 0;
  let rootNonImagesCount = 0;
  let totalImages = 0;
  let totalNonImages = 0;
  let totalBytes = 0;

  const trackSkippedExt = (fileName) => {
    const ext = path.extname(fileName).toLowerCase() || '(không đuôi)';
    skippedExtensions[ext] = (skippedExtensions[ext] || 0) + 1;
  };

  for (const entry of rootEntries) {
    const fullEntryPath = path.join(resolvedRoot, entry.name);
    if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (allowedExts.has(ext)) {
        rootLooseImagesCount += 1;
      } else {
        rootNonImagesCount += 1;
        totalNonImages += 1;
        trackSkippedExt(entry.name);
      }
      continue;
    }

    if (!entry.isDirectory()) continue;

    const images = [];
    let folderNonImages = 0;
    let folderBytes = 0;

    const walkSub = (dirPath) => {
      let subEntries;
      try {
        subEntries = fs.readdirSync(dirPath, { withFileTypes: true });
      } catch {
        return;
      }
      for (const sub of subEntries) {
        const subFull = path.join(dirPath, sub.name);
        if (sub.isDirectory()) {
          if (recursiveInSubfolder) {
            walkSub(subFull);
          }
        } else if (sub.isFile()) {
          const ext = path.extname(sub.name).toLowerCase();
          if (allowedExts.has(ext)) {
            let size = 0;
            try {
              size = fs.statSync(subFull).size;
            } catch {
              size = 0;
            }
            folderBytes += size;
            images.push({
              fullPath: subFull,
              relativePath: path.relative(fullEntryPath, subFull),
              fileName: sub.name,
              size,
              ext,
            });
          } else {
            folderNonImages += 1;
            totalNonImages += 1;
            trackSkippedExt(sub.name);
          }
        }
      }
    };

    walkSub(fullEntryPath);

    if (images.length > 0) {
      images.sort((a, b) => naturalCompare(a.fileName, b.fileName) || naturalCompare(a.relativePath, b.relativePath));
      const folderId = generateFolderId(entry.name, usedIds);
      totalImages += images.length;
      totalBytes += folderBytes;
      validFolders.push({
        folderId,
        sourceName: entry.name,
        newName: entry.name,
        sourcePath: fullEntryPath,
        imageCount: images.length,
        nonImageCount: folderNonImages,
        totalBytes: folderBytes,
        skip: false,
        excelOrder: null,
        images,
      });
    } else {
      emptyFolders.push({
        sourceName: entry.name,
        sourcePath: fullEntryPath,
        nonImageCount: folderNonImages,
        reason: folderNonImages > 0 ? `Chỉ chứa ${folderNonImages} file không phải ảnh` : 'Thư mục trống (0 ảnh)',
      });
    }
  }

  validFolders.sort((a, b) => naturalCompare(a.sourceName, b.sourceName));
  validFolders.forEach((folder, index) => {
    folder.originalIndex = index + 1;
  });
  emptyFolders.sort((a, b) => naturalCompare(a.sourceName, b.sourceName));

  return {
    sourceDir: resolvedRoot,
    sourceName: path.basename(resolvedRoot),
    suggestedOutputDir: suggestOutputDir(resolvedRoot),
    includeExtraFormats,
    recursiveInSubfolder,
    validFolders,
    emptyFolders,
    rootLooseImagesCount,
    rootNonImagesCount,
    totalSubfolders: validFolders.length + emptyFolders.length,
    totalImages,
    totalNonImages,
    totalBytes,
    skippedExtensions,
  };
}

export function validateAndResolveFolders(folders, { autoResolveDuplicates = false } = {}) {
  const activeItems = [];
  const invalidItems = [];
  const nameBuckets = new Map();

  const annotated = folders.map((folder) => {
    const newName = String(folder.newName ?? folder.sourceName ?? '').trim();
    const isSkipped = Boolean(folder.skip);
    const check = isSkipped ? { valid: true, reason: null, cleaned: newName } : validateFolderName(newName);
    const item = {
      ...folder,
      newName,
      effectiveName: newName,
      isRenamed: newName !== folder.sourceName,
      isValidName: check.valid,
      nameError: check.reason,
      cleanedSuggestion: check.cleaned,
      hasDuplicate: false,
      wasAutoRenamed: false,
    };

    if (!isSkipped) {
      activeItems.push(item);
      if (!check.valid) {
        invalidItems.push({
          folderId: item.folderId,
          sourceName: item.sourceName,
          newName: item.newName,
          reason: check.reason,
        });
      } else {
        const key = newName.toLowerCase();
        const bucket = nameBuckets.get(key) || [];
        bucket.push(item);
        nameBuckets.set(key, bucket);
      }
    }
    return item;
  });

  const duplicateGroups = [];
  const usedLowerNames = new Set();

  for (const item of activeItems) {
    if (!item.isValidName) continue;
    const baseLower = item.newName.toLowerCase();
    const bucket = nameBuckets.get(baseLower) || [];
    if (bucket.length > 1) {
      if (autoResolveDuplicates) {
        let candidate = item.newName;
        let n = 2;
        while (usedLowerNames.has(candidate.toLowerCase())) {
          candidate = `${item.newName} (${n})`;
          n += 1;
        }
        if (candidate !== item.newName) {
          item.wasAutoRenamed = true;
        }
        item.effectiveName = candidate;
        usedLowerNames.add(candidate.toLowerCase());
      } else {
        item.hasDuplicate = true;
      }
    } else {
      usedLowerNames.add(baseLower);
    }
  }

  for (const [, bucket] of nameBuckets.entries()) {
    if (bucket.length > 1) {
      duplicateGroups.push({
        targetName: bucket[0].newName,
        count: bucket.length,
        folderIds: bucket.map((item) => item.folderId),
        sourceNames: bucket.map((item) => item.sourceName),
      });
    }
  }

  const renamedCount = activeItems.filter((item) => item.effectiveName !== item.sourceName).length;
  const skippedCount = folders.length - activeItems.length;

  return {
    valid: invalidItems.length === 0 && (autoResolveDuplicates || duplicateGroups.length === 0),
    items: annotated,
    invalidItems,
    duplicateGroups,
    activeCount: activeItems.length,
    skippedCount,
    renamedCount,
  };
}

export function applyExcelRenameItems(folders, excelRows = []) {
  const byId = new Map();
  for (const folder of folders) {
    byId.set(String(folder.folderId).trim().toUpperCase(), folder);
  }

  const seenIds = new Set();
  const duplicateIdsInExcel = [];
  const unknownIds = [];
  const updatesById = new Map();

  let orderCounter = 0;
  for (const row of excelRows) {
    const rawId = String(row.folderId ?? '').trim().toUpperCase();
    if (!rawId) continue;

    if (!byId.has(rawId)) {
      unknownIds.push({ rowNumber: row.rowNumber, folderId: rawId, newName: row.newName || '' });
      continue;
    }

    if (seenIds.has(rawId)) {
      duplicateIdsInExcel.push({ rowNumber: row.rowNumber, folderId: rawId });
    }
    seenIds.add(rawId);
    orderCounter += 1;

    updatesById.set(rawId, {
      newName: typeof row.newName === 'string' ? row.newName.trim() : '',
      skip: Boolean(row.skip),
      excelOrder: orderCounter,
    });
  }

  let matchedCount = 0;
  let renamedCount = 0;
  let unchangedCount = 0;
  let skippedMarkedCount = 0;

  const updatedFolders = folders.map((folder) => {
    const key = String(folder.folderId).trim().toUpperCase();
    const update = updatesById.get(key);
    if (!update) {
      return { ...folder };
    }
    matchedCount += 1;
    // Empty newName cell means keep original folder name (convenient when user only fills rows they want to rename)
    const nextName = update.newName ? update.newName : folder.sourceName;
    if (update.skip) {
      skippedMarkedCount += 1;
    } else if (nextName !== folder.sourceName) {
      renamedCount += 1;
    } else {
      unchangedCount += 1;
    }

    return {
      ...folder,
      newName: nextName,
      skip: update.skip,
      excelOrder: update.excelOrder,
    };
  });

  return {
    folders: updatedFolders,
    summary: {
      totalExcelRows: excelRows.length,
      matchedCount,
      renamedCount,
      unchangedCount,
      skippedMarkedCount,
      unmatchedFolderCount: folders.length - matchedCount,
      unknownIds,
      duplicateIdsInExcel,
    },
  };
}

export function buildDistributionPlan(folders, options = {}) {
  const maxPerGroup = Math.max(1, Math.min(500, Number.parseInt(String(options.maxPerGroup ?? DEFAULT_MAX_PER_GROUP), 10) || DEFAULT_MAX_PER_GROUP));
  const rawPrefix = typeof options.groupPrefix === 'string' ? options.groupPrefix.trim() : DEFAULT_GROUP_PREFIX;
  const groupPrefix = sanitizeWindowsFolderName(rawPrefix) || DEFAULT_GROUP_PREFIX;
  const alwaysWrapGroup = Boolean(options.alwaysWrapGroup);
  const sortBy = ['newName', 'sourceName', 'excelOrder'].includes(options.sortBy) ? options.sortBy : 'newName';
  const autoResolveDuplicates = Boolean(options.autoResolveDuplicates);

  const validation = validateAndResolveFolders(folders, { autoResolveDuplicates });
  const active = validation.items.filter((item) => !item.skip);

  const sortedActive = [...active].sort((a, b) => {
    if (sortBy === 'excelOrder') {
      const ao = a.excelOrder ?? Number.MAX_SAFE_INTEGER;
      const bo = b.excelOrder ?? Number.MAX_SAFE_INTEGER;
      if (ao !== bo) return ao - bo;
      return a.originalIndex - b.originalIndex;
    }
    if (sortBy === 'sourceName') {
      return naturalCompare(a.sourceName, b.sourceName);
    }
    return naturalCompare(a.effectiveName, b.effectiveName) || naturalCompare(a.sourceName, b.sourceName);
  });

  const shouldSplit = alwaysWrapGroup || sortedActive.length > maxPerGroup;
  const groups = [];

  if (sortedActive.length > 0) {
    if (!shouldSplit) {
      const groupImages = sortedActive.reduce((sum, f) => sum + f.imageCount, 0);
      const groupBytes = sortedActive.reduce((sum, f) => sum + f.totalBytes, 0);
      groups.push({
        groupIndex: 1,
        groupName: null,
        displayLabel: 'Lưu trực tiếp (≤ ' + maxPerGroup + ' folder)',
        folderCount: sortedActive.length,
        imageCount: groupImages,
        totalBytes: groupBytes,
        folders: sortedActive,
      });
    } else {
      const totalGroups = Math.ceil(sortedActive.length / maxPerGroup);
      const padWidth = totalGroups >= 100 ? 3 : 2;
      for (let i = 0; i < totalGroups; i += 1) {
        const chunk = sortedActive.slice(i * maxPerGroup, (i + 1) * maxPerGroup);
        const groupName = `${groupPrefix}${String(i + 1).padStart(padWidth, '0')}`;
        const groupImages = chunk.reduce((sum, f) => sum + f.imageCount, 0);
        const groupBytes = chunk.reduce((sum, f) => sum + f.totalBytes, 0);
        groups.push({
          groupIndex: i + 1,
          groupName,
          displayLabel: groupName,
          folderCount: chunk.length,
          imageCount: groupImages,
          totalBytes: groupBytes,
          folders: chunk,
        });
      }
    }
  }

  const totalImages = sortedActive.reduce((sum, f) => sum + f.imageCount, 0);
  const totalBytes = sortedActive.reduce((sum, f) => sum + f.totalBytes, 0);

  return {
    shouldSplit,
    maxPerGroup,
    groupPrefix,
    alwaysWrapGroup,
    sortBy,
    autoResolveDuplicates,
    totalActiveFolders: sortedActive.length,
    totalSkippedFolders: validation.skippedCount,
    renamedCount: validation.renamedCount,
    totalImages,
    totalBytes,
    groupCount: shouldSplit ? groups.length : (sortedActive.length > 0 ? 1 : 0),
    validation: {
      valid: validation.valid,
      invalidItems: validation.invalidItems,
      duplicateGroups: validation.duplicateGroups,
    },
    groups,
    allItems: validation.items,
  };
}

function stripImagesFromFolder(folder) {
  const { images, ...rest } = folder;
  return rest;
}

export function serializePlanForClient(plan) {
  return {
    ...plan,
    groups: plan.groups.map((g) => ({
      ...g,
      folders: g.folders.map(stripImagesFromFolder),
    })),
    allItems: plan.allItems.map(stripImagesFromFolder),
  };
}

function resolveUniqueFilePath(targetDir, fileName) {
  const ext = path.extname(fileName);
  const base = path.basename(fileName, ext);
  let candidate = path.join(targetDir, fileName);
  let counter = 2;
  while (fs.existsSync(candidate)) {
    candidate = path.join(targetDir, `${base} (${counter})${ext}`);
    counter += 1;
  }
  return candidate;
}

async function moveFileSafe(src, dest) {
  try {
    await fs.promises.rename(src, dest);
  } catch (err) {
    if (err?.code === 'EXDEV') {
      await fs.promises.copyFile(src, dest);
      await fs.promises.unlink(src);
    } else {
      throw err;
    }
  }
}

export function formatOrganizerReport(results, format = 'csv') {
  const items = Array.isArray(results) ? results : [];
  if (format === 'json') {
    return {
      contentType: 'application/json; charset=utf-8',
      fileName: 'folder-organizer-report.json',
      body: JSON.stringify(items, null, 2),
    };
  }

  const escapeCsv = (val) => {
    const str = String(val ?? '');
    if (/[",\n\r]/.test(str)) {
      return `"${str.replaceAll('"', '""')}"`;
    }
    return str;
  };

  const headers = ['folder_id', 'ten_folder_goc', 'ten_folder_moi', 'nhom', 'so_anh_thanh_cong', 'so_anh_bo_qua', 'so_anh_loi', 'trang_thai', 'duong_dan_dich'];
  const lines = [
    headers.join(','),
    ...items.map((r) => [
      r.folderId,
      r.sourceName,
      r.finalName,
      r.groupName || '',
      r.copiedCount,
      r.skippedCount,
      r.failedCount,
      r.status,
      r.destFolderPath,
    ].map(escapeCsv).join(',')),
  ];

  return {
    contentType: 'text/csv; charset=utf-8',
    fileName: 'folder-organizer-report.csv',
    body: `\uFEFF${lines.join('\r\n')}`,
  };
}

export class FolderOrganizerService extends EventEmitter {
  constructor() {
    super();
    this.scanCache = null;
    this.planOptions = {
      maxPerGroup: DEFAULT_MAX_PER_GROUP,
      groupPrefix: DEFAULT_GROUP_PREFIX,
      alwaysWrapGroup: false,
      sortBy: 'newName',
      autoResolveDuplicates: false,
    };
    this.activePromise = null;
    this.stopRequested = false;
    this.state = this.createInitialState();
  }

  createInitialState() {
    return {
      status: 'idle',
      mode: 'copy',
      sourceDir: '',
      outputDir: '',
      totalFolders: 0,
      processedFolders: 0,
      totalImages: 0,
      processedImages: 0,
      copiedImages: 0,
      skippedImages: 0,
      failedImages: 0,
      percent: 0,
      currentFolder: '',
      currentGroup: '',
      startedAt: null,
      finishedAt: null,
      errorMessage: null,
      createdGroups: [],
      results: [],
      latestLogs: [],
    };
  }

  getSnapshot() {
    return {
      ...this.state,
      createdGroups: [...this.state.createdGroups],
      results: [...this.state.results],
      latestLogs: [...this.state.latestLogs],
    };
  }

  emitState() {
    this.emit('state', this.getSnapshot());
  }

  addLog(level, message, extra = {}) {
    const entry = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      timestamp: new Date().toISOString(),
      level,
      message,
      ...extra,
    };
    this.state.latestLogs.unshift(entry);
    if (this.state.latestLogs.length > MAX_LOGS) {
      this.state.latestLogs.length = MAX_LOGS;
    }
  }

  isRunning() {
    return ['running', 'stopping'].includes(this.state.status);
  }

  updatePlanOptions(options = {}) {
    if (options.maxPerGroup !== undefined) {
      this.planOptions.maxPerGroup = Math.max(1, Math.min(500, Number.parseInt(String(options.maxPerGroup), 10) || DEFAULT_MAX_PER_GROUP));
    }
    if (typeof options.groupPrefix === 'string') {
      this.planOptions.groupPrefix = options.groupPrefix.trim() || DEFAULT_GROUP_PREFIX;
    }
    if (typeof options.alwaysWrapGroup === 'boolean') {
      this.planOptions.alwaysWrapGroup = options.alwaysWrapGroup;
    }
    if (['newName', 'sourceName', 'excelOrder'].includes(options.sortBy)) {
      this.planOptions.sortBy = options.sortBy;
    }
    if (typeof options.autoResolveDuplicates === 'boolean') {
      this.planOptions.autoResolveDuplicates = options.autoResolveDuplicates;
    }
  }

  scan(sourceDir, options = {}) {
    if (this.isRunning()) {
      throw new Error('Đang có tiến trình xử lý chạy. Vui lòng chờ hoàn tất hoặc dừng trước khi quét lại.');
    }
    this.updatePlanOptions(options);
    const scanned = scanParentFolder(sourceDir, {
      includeExtraFormats: options.includeExtraFormats,
      recursiveInSubfolder: options.recursiveInSubfolder,
    });
    this.scanCache = scanned;
    const plan = buildDistributionPlan(scanned.validFolders, this.planOptions);
    return this.buildClientPayload(plan);
  }

  buildClientPayload(plan, extra = {}) {
    if (!this.scanCache) {
      throw new Error('Chưa quét thư mục cha nào.');
    }
    const { validFolders, ...scanMeta } = this.scanCache;
    return {
      scan: scanMeta,
      plan: serializePlanForClient(plan),
      ...extra,
    };
  }

  getCurrentPlan(options = {}) {
    if (!this.scanCache) {
      throw new Error('Chưa có dữ liệu quét. Hãy quét thư mục cha trước.');
    }
    this.updatePlanOptions(options);
    const plan = buildDistributionPlan(this.scanCache.validFolders, this.planOptions);
    return this.buildClientPayload(plan);
  }

  updateFolders(updates = [], options = {}) {
    if (!this.scanCache) {
      throw new Error('Chưa có dữ liệu quét. Hãy quét thư mục cha trước.');
    }
    if (this.isRunning()) {
      throw new Error('Không thể chỉnh sửa danh sách khi đang xử lý.');
    }
    this.updatePlanOptions(options);

    const updateMap = new Map();
    for (const item of updates) {
      if (!item?.folderId) continue;
      updateMap.set(String(item.folderId).trim().toUpperCase(), item);
    }

    this.scanCache.validFolders = this.scanCache.validFolders.map((folder) => {
      const patch = updateMap.get(folder.folderId.toUpperCase());
      if (!patch) return folder;
      return {
        ...folder,
        newName: typeof patch.newName === 'string' ? patch.newName : folder.newName,
        skip: typeof patch.skip === 'boolean' ? patch.skip : folder.skip,
      };
    });

    const plan = buildDistributionPlan(this.scanCache.validFolders, this.planOptions);
    return this.buildClientPayload(plan);
  }

  applyExcelImport(excelRows, options = {}) {
    if (!this.scanCache) {
      throw new Error('Vui lòng quét thư mục cha trước khi nhập file Excel.');
    }
    if (this.isRunning()) {
      throw new Error('Không thể nhập Excel khi tiến trình xử lý đang chạy.');
    }
    this.updatePlanOptions(options);

    const applied = applyExcelRenameItems(this.scanCache.validFolders, excelRows);
    this.scanCache.validFolders = applied.folders;
    const plan = buildDistributionPlan(this.scanCache.validFolders, this.planOptions);
    return this.buildClientPayload(plan, { importSummary: applied.summary });
  }

  sanitizeInvalidNames(options = {}) {
    if (!this.scanCache) {
      throw new Error('Chưa có dữ liệu quét.');
    }
    this.updatePlanOptions(options);
    this.scanCache.validFolders = this.scanCache.validFolders.map((folder) => {
      const check = validateFolderName(folder.newName);
      if (check.valid) return folder;
      return {
        ...folder,
        newName: check.cleaned || folder.sourceName,
      };
    });
    const plan = buildDistributionPlan(this.scanCache.validFolders, this.planOptions);
    return this.buildClientPayload(plan);
  }

  resetRenames(options = {}) {
    if (!this.scanCache) {
      throw new Error('Chưa có dữ liệu quét.');
    }
    this.updatePlanOptions(options);
    this.scanCache.validFolders = this.scanCache.validFolders.map((folder) => ({
      ...folder,
      newName: folder.sourceName,
      skip: false,
      excelOrder: null,
    }));
    const plan = buildDistributionPlan(this.scanCache.validFolders, this.planOptions);
    return this.buildClientPayload(plan);
  }

  getDataForExcelExport(options = {}) {
    if (!this.scanCache) {
      throw new Error('Vui lòng quét thư mục cha trước khi xuất Excel.');
    }
    this.updatePlanOptions(options);
    const plan = buildDistributionPlan(this.scanCache.validFolders, this.planOptions);
    return {
      sourceDir: this.scanCache.sourceDir,
      sourceName: this.scanCache.sourceName,
      folders: this.scanCache.validFolders,
      plan,
    };
  }

  async startJob(config = {}) {
    if (this.isRunning()) {
      throw new Error('Tiến trình lọc & chia thư mục đang chạy.');
    }
    if (!this.scanCache) {
      throw new Error('Vui lòng quét thư mục cha trước khi bắt đầu.');
    }

    const cleanedOut = cleanFolderPath(config.outputDir);
    if (!cleanedOut) {
      throw new Error('Vui lòng chọn thư mục lưu kết quả.');
    }
    const resolvedOutputDir = path.resolve(cleanedOut);
    if (isSubPath(this.scanCache.sourceDir, resolvedOutputDir)) {
      throw new Error('Thư mục lưu không được trùng hoặc nằm bên trong thư mục cha nguồn (tránh vòng lặp và mất dữ liệu).');
    }

    this.updatePlanOptions(config);

    // Optional inline updates sent right on start
    if (Array.isArray(config.folderOverrides) && config.folderOverrides.length > 0) {
      this.updateFolders(config.folderOverrides, config);
    }

    const plan = buildDistributionPlan(this.scanCache.validFolders, this.planOptions);
    if (plan.totalActiveFolders === 0) {
      throw new Error('Không có thư mục con nào được chọn để xử lý.');
    }
    if (!plan.validation.valid) {
      if (plan.validation.invalidItems.length > 0) {
        throw new Error(`Có ${plan.validation.invalidItems.length} thư mục chứa tên không hợp lệ trên Windows. Hãy sửa hoặc bấm "Làm sạch tên" trước khi chạy.`);
      }
      if (plan.validation.duplicateGroups.length > 0) {
        throw new Error(`Phát hiện ${plan.validation.duplicateGroups.length} nhóm tên folder bị trùng (ví dụ: "${plan.validation.duplicateGroups[0].targetName}"). Hãy đổi tên hoặc bật "Tự thêm hậu tố (2)".`);
      }
    }

    const mode = config.mode === 'move' ? 'move' : 'copy';
    const flattenImages = config.flattenImages !== false;
    const conflictMode = ['rename', 'skip', 'overwrite'].includes(config.conflictMode) ? config.conflictMode : 'rename';

    this.stopRequested = false;
    this.state = {
      ...this.createInitialState(),
      status: 'running',
      mode,
      sourceDir: this.scanCache.sourceDir,
      outputDir: resolvedOutputDir,
      totalFolders: plan.totalActiveFolders,
      totalImages: plan.totalImages,
      startedAt: new Date().toISOString(),
    };
    this.addLog('info', `Bắt đầu ${mode === 'move' ? 'di chuyển' : 'sao chép'} ${plan.totalActiveFolders} folder (${plan.totalImages} ảnh) vào ${resolvedOutputDir}`);
    this.emitState();

    this.activePromise = this.runJobLoop(plan, {
      outputDir: resolvedOutputDir,
      mode,
      flattenImages,
      conflictMode,
    });

    return this.getSnapshot();
  }

  async runJobLoop(plan, { outputDir, mode, flattenImages, conflictMode }) {
    let lastEmitAt = Date.now();
    const maybeEmit = (force = false) => {
      const now = Date.now();
      if (force || now - lastEmitAt >= 120) {
        lastEmitAt = now;
        this.emitState();
      }
    };

    try {
      await fs.promises.mkdir(outputDir, { recursive: true });

      for (const group of plan.groups) {
        if (this.stopRequested) break;

        const groupRoot = group.groupName ? path.join(outputDir, group.groupName) : outputDir;
        await fs.promises.mkdir(groupRoot, { recursive: true });

        const groupRecord = {
          groupIndex: group.groupIndex,
          groupName: group.groupName || path.basename(outputDir),
          groupPath: groupRoot,
          folderCount: 0,
          imageCount: 0,
        };
        this.state.createdGroups.push(groupRecord);
        this.state.currentGroup = group.groupName || 'Thư mục gốc đích';

        for (const folder of group.folders) {
          if (this.stopRequested) break;

          const finalName = folder.effectiveName || folder.newName || folder.sourceName;
          const destFolderPath = path.join(groupRoot, finalName);
          this.state.currentFolder = finalName;
          await fs.promises.mkdir(destFolderPath, { recursive: true });

          let copiedCount = 0;
          let skippedCount = 0;
          let failedCount = 0;

          for (const img of folder.images) {
            if (this.stopRequested) break;

            try {
              let destDir = destFolderPath;
              if (!flattenImages) {
                const relSubDir = path.dirname(img.relativePath);
                if (relSubDir && relSubDir !== '.') {
                  destDir = path.join(destFolderPath, relSubDir);
                  await fs.promises.mkdir(destDir, { recursive: true });
                }
              }

              let destFilePath = path.join(destDir, img.fileName);
              if (fs.existsSync(destFilePath)) {
                if (conflictMode === 'skip') {
                  skippedCount += 1;
                  this.state.skippedImages += 1;
                  this.state.processedImages += 1;
                  this.state.percent = this.state.totalImages > 0
                    ? Math.round((this.state.processedImages / this.state.totalImages) * 100)
                    : 100;
                  maybeEmit(false);
                  continue;
                }
                if (conflictMode === 'rename') {
                  destFilePath = resolveUniqueFilePath(destDir, img.fileName);
                }
              }

              if (mode === 'move') {
                await moveFileSafe(img.fullPath, destFilePath);
              } else {
                await fs.promises.copyFile(img.fullPath, destFilePath);
              }

              copiedCount += 1;
              this.state.copiedImages += 1;
            } catch (err) {
              failedCount += 1;
              this.state.failedImages += 1;
              this.addLog('error', `Lỗi xử lý ảnh ${img.fileName}: ${err instanceof Error ? err.message : String(err)}`, {
                folderId: folder.folderId,
                folderName: finalName,
              });
            }

            this.state.processedImages += 1;
            this.state.percent = this.state.totalImages > 0
              ? Math.round((this.state.processedImages / this.state.totalImages) * 100)
              : 100;
            maybeEmit(false);
          }

          this.state.processedFolders += 1;
          groupRecord.folderCount += 1;
          groupRecord.imageCount += copiedCount;

          const folderStatus = this.stopRequested
            ? 'stopped'
            : failedCount > 0
              ? 'partial'
              : 'completed';

          this.state.results.push({
            folderId: folder.folderId,
            sourceName: folder.sourceName,
            finalName,
            groupName: group.groupName,
            destFolderPath,
            imageCount: folder.imageCount,
            copiedCount,
            skippedCount,
            failedCount,
            status: folderStatus,
          });

          const renameNote = finalName !== folder.sourceName ? ` (đổi từ "${folder.sourceName}")` : '';
          this.addLog(
            failedCount > 0 ? 'warning' : 'success',
            `${finalName}${renameNote}: ${copiedCount}/${folder.imageCount} ảnh${skippedCount ? `, bỏ qua ${skippedCount}` : ''}${failedCount ? `, lỗi ${failedCount}` : ''}`,
            {
              folderId: folder.folderId,
              folderName: finalName,
              groupName: group.groupName,
              destFolderPath,
            },
          );
          maybeEmit(true);
        }
      }

      this.state.finishedAt = new Date().toISOString();
      if (this.stopRequested) {
        this.state.status = 'stopped';
        this.addLog('warning', `Đã dừng an toàn tại ${this.state.processedFolders}/${this.state.totalFolders} folder.`);
      } else {
        this.state.status = 'completed';
        this.state.percent = 100;
        this.addLog(
          'success',
          `Hoàn tất! Đã xử lý ${this.state.processedFolders} folder (${this.state.copiedImages} ảnh thành công, ${this.state.skippedImages} bỏ qua, ${this.state.failedImages} lỗi).`,
        );
      }
      this.emitState();
    } catch (err) {
      this.state.status = 'error';
      this.state.finishedAt = new Date().toISOString();
      this.state.errorMessage = err instanceof Error ? err.message : String(err);
      this.addLog('error', `Lỗi hệ thống: ${this.state.errorMessage}`);
      this.emitState();
    }
  }

  stopJob() {
    if (!this.isRunning()) {
      return { stopped: false, message: 'Không có tiến trình nào đang chạy.' };
    }
    this.stopRequested = true;
    this.state.status = 'stopping';
    this.addLog('warning', 'Đang dừng an toàn sau file hiện tại…');
    this.emitState();
    return { stopped: true, message: 'Đã gửi lệnh dừng an toàn.' };
  }

  exportReport(format = 'csv') {
    return formatOrganizerReport(this.state.results, format);
  }
}

export const defaultFolderOrganizer = new FolderOrganizerService();
