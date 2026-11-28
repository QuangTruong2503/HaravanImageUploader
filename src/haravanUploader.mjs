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

export function loadUploadHistory(historyPath) {
  try {
    if (!fs.existsSync(historyPath)) return {};
    const raw = fs.readFileSync(historyPath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function saveUploadHistory(historyPath, history) {
  const dir = path.dirname(historyPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const serialized = JSON.stringify(history, null, 2);
  const tmpPath = `${historyPath}.tmp`;
  try {
    fs.writeFileSync(tmpPath, serialized, 'utf8');
    fs.renameSync(tmpPath, historyPath);
  } catch {
    fs.writeFileSync(historyPath, serialized, 'utf8');
  }
}

export function formatHistoryExport(history, format = 'json') {
  const rows = Object.entries(history || {})
    .map(([fileName, entry]) => ({
      fileName,
      cdnUrl: entry?.url || '',
      id: entry?.id ?? '',
      uploadedAt: entry?.uploadedAt || '',
    }))
    .sort((a, b) => a.fileName.localeCompare(b.fileName, 'vi'));

  if (String(format).toLowerCase() === 'csv') {
    const escapeCsv = (value) => {
      const text = String(value ?? '');
      return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
    };
    const header = ['fileName', 'cdnUrl', 'id', 'uploadedAt'].join(',');
    const lines = rows.map((row) => [row.fileName, row.cdnUrl, row.id, row.uploadedAt].map(escapeCsv).join(','));
    return {
      contentType: 'text/csv; charset=utf-8',
      fileName: `haravan-upload-urls-${new Date().toISOString().slice(0, 10)}.csv`,
      body: `\uFEFF${[header, ...lines].join('\r\n')}`,
      count: rows.length,
    };
  }

  return {
    contentType: 'application/json; charset=utf-8',
    fileName: `haravan-upload-urls-${new Date().toISOString().slice(0, 10)}.json`,
    body: JSON.stringify(rows, null, 2),
    count: rows.length,
  };
}

export async function uploadBatch(page, batchFiles, timeoutMs = DEFAULT_BATCH_TIMEOUT_MS) {
  const results = [];
  let finishedCount = 0;

  return new Promise((resolve, reject) => {
    let settled = false;

    const finish = (payload) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      page.off('response', onResponse);
      resolve(payload);
    };

    const timer = setTimeout(() => {
      finish({ results, timedOut: true });
    }, timeoutMs);

    const onResponse = async (response) => {
      if (!response.url().includes(UPLOAD_API_PART) || response.request().method() !== 'POST') {
        return;
      }
      finishedCount++;
      try {
        const json = await response.json();
        const fileData = json?.data?.data;
        const hasError = Boolean(json?.data?.hasError) || !response.ok();
        results.push({
          ok: !hasError && Boolean(fileData?.url),
          fileName: fileData?.fileName || null,
          url: fileData?.url || null,
          id: fileData?.id || null,
          size: fileData?.size || null,
          createdDate: fileData?.createdDate || null,
          error: json?.data?.errorMessage || (response.ok() ? null : `HTTP ${response.status()}`),
        });
      } catch (err) {
        results.push({
          ok: false,
          fileName: null,
          url: null,
          id: null,
          error: err instanceof Error ? err.message : String(err),
        });
      }

      if (finishedCount >= batchFiles.length) {
        finish({ results, timedOut: false });
      }
    };

    page.on('response', onResponse);

    const fileInput = page.locator('input[type="file"]').first();
    fileInput
      .setInputFiles(batchFiles.map((file) => file.fullPath))
      .catch((err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        page.off('response', onResponse);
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
    this.loginWaitTimeoutMs = options.loginWaitTimeoutMs ?? LOGIN_WAIT_TIMEOUT_MS;

    this.loginContext = null;
    this.loginProcess = null;
    this.activeUploadPromise = null;
    this.abortFlag = false;
    this.state = this.createInitialState();
  }

  createInitialState() {
    return {
      status: 'idle',
      shopUrl: DEFAULT_HARAVAN_FILES_URL,
      folderPath: '',
      batchSize: DEFAULT_BATCH_SIZE,
      skipUploaded: true,
      headless: false,
      batchIndex: 0,
      totalBatches: 0,
      total: 0,
      pendingTotal: 0,
      processedCount: 0,
      uploadedCount: 0,
      failedCount: 0,
      skippedCount: 0,
      percent: 0,
      startedAt: null,
      finishedAt: null,
      errorCode: null,
      errorMessage: null,
      failedFiles: [],
      latestLogs: [],
      historyCount: Object.keys(loadUploadHistory(this.historyPath)).length,
      loginWindowOpen: false,
    };
  }

  getSnapshot() {
    return {
      ...this.state,
      historyCount: Object.keys(loadUploadHistory(this.historyPath)).length,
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

  scanFolder(folderPath, { skipUploaded = true } = {}) {
    const scanned = scanImagesRecursive(folderPath);
    const history = loadUploadHistory(this.historyPath);

    let uploadedCount = 0;
    const files = scanned.files.map((file) => {
      const record = history[file.fileName];
      const uploaded = Boolean(record?.url);
      if (uploaded) uploadedCount++;
      return {
        fileName: file.fileName,
        relativePath: file.relativePath,
        size: file.size,
        uploaded,
        cdnUrl: record?.url || null,
      };
    });

    const pendingCount = skipUploaded ? files.length - uploadedCount : files.length;

    return {
      folderPath: scanned.rootDir,
      totalFiles: files.length,
      uploadedCount,
      pendingCount,
      duplicateNames: scanned.duplicateNames,
      historyCount: Object.keys(history).length,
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

  exportHistory(format = 'json') {
    const history = loadUploadHistory(this.historyPath);
    return formatHistoryExport(history, format);
  }

  async startUpload(options = {}) {
    if (this.activeUploadPromise) {
      throw new Error('Đang có một tiến trình upload chạy. Hãy chờ hoàn tất hoặc bấm Dừng.');
    }
    if (this.loginContext || this.loginProcess) {
      throw new Error('Cửa sổ đăng nhập Haravan đang mở. Hãy đóng cửa sổ trình duyệt đó trước khi bắt đầu upload.');
    }

    const shopUrl = normalizeHaravanFilesUrl(options.shopUrl);
    const batchSize = Math.max(1, Math.min(50, Number.parseInt(options.batchSize ?? DEFAULT_BATCH_SIZE, 10) || DEFAULT_BATCH_SIZE));
    const skipUploaded = options.skipUploaded !== false;
    const headless = Boolean(options.headless);
    const retryFailedOnly = Boolean(options.retryFailedOnly);

    let folderPath = '';
    let queueFiles = [];
    let skippedCount = 0;
    let totalFound = 0;
    let duplicateNames = [];

    const history = loadUploadHistory(this.historyPath);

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
        if (skipUploaded && history[file.fileName]?.url) {
          skippedCount++;
        } else {
          queueFiles.push(file);
        }
      }
    }

    this.abortFlag = false;
    const totalBatches = Math.ceil(queueFiles.length / batchSize);
    this.state = {
      ...this.createInitialState(),
      status: queueFiles.length ? 'running' : 'completed',
      shopUrl,
      folderPath,
      batchSize,
      skipUploaded,
      headless,
      batchIndex: 0,
      totalBatches,
      total: totalFound,
      pendingTotal: queueFiles.length,
      processedCount: 0,
      uploadedCount: 0,
      failedCount: 0,
      skippedCount,
      percent: queueFiles.length ? 0 : 100,
      startedAt: new Date().toISOString(),
      finishedAt: queueFiles.length ? null : new Date().toISOString(),
      failedFiles: [],
      latestLogs: [],
      historyCount: Object.keys(history).length,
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
        message: `Tất cả ${skippedCount} ảnh đã có trong lịch sử upload. Không có ảnh mới cần tải lên.`,
      });
      return this.getSnapshot();
    }

    this.pushLog({
      level: 'info',
      message: `Bắt đầu upload ${queueFiles.length} ảnh (${totalBatches} batch, ${batchSize} ảnh/batch)${skippedCount ? `, bỏ qua ${skippedCount} ảnh đã tải` : ''}.`,
    });

    this.activeUploadPromise = this.runUploadJob({
      shopUrl,
      queueFiles,
      batchSize,
      headless,
      history,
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

  async runUploadJob({ shopUrl, queueFiles, batchSize, headless, history }) {
    let context = null;
    try {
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
      await page.goto(shopUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await sleep(1200);

      const loggedIn = await this.waitForLoginIfNeeded(page, shopUrl, headless);
      if (!loggedIn) {
        this.state.status = 'stopped';
        this.state.finishedAt = new Date().toISOString();
        this.pushLog({ level: 'warning', message: 'Đã dừng tiến trình theo yêu cầu.' });
        return;
      }

      const fileInput = page.locator('input[type="file"]').first();
      await fileInput.waitFor({ state: 'attached', timeout: 30000 });

      for (let i = 0; i < queueFiles.length; i += batchSize) {
        if (this.abortFlag) {
          this.state.status = 'stopped';
          this.state.finishedAt = new Date().toISOString();
          this.pushLog({
            level: 'warning',
            message: `Đã dừng an toàn sau batch ${this.state.batchIndex}/${this.state.totalBatches}. Lịch sử đã được lưu.`,
          });
          return;
        }

        const batchIndex = Math.floor(i / batchSize) + 1;
        const batchFiles = queueFiles.slice(i, i + batchSize);
        this.state.batchIndex = batchIndex;
        this.pushLog({
          level: 'info',
          message: `Đang tải batch ${batchIndex}/${this.state.totalBatches} (${batchFiles.length} ảnh)...`,
        });

        const { results, timedOut } = await uploadBatch(page, batchFiles, this.batchTimeoutMs);

        const matchedNames = new Set();
        let historyDirty = false;

        for (const item of results) {
          if (item.ok && item.url) {
            const matchedFile = batchFiles.find(
              (file) => file.fileName === item.fileName
                || file.fileName.toLowerCase() === String(item.fileName || '').toLowerCase(),
            );
            const resolvedName = matchedFile?.fileName || item.fileName || 'unknown';
            matchedNames.add(resolvedName.toLowerCase());

            history[resolvedName] = {
              uploadedAt: item.createdDate || new Date().toISOString(),
              url: item.url,
              id: item.id,
              relativePath: matchedFile?.relativePath || resolvedName,
            };
            historyDirty = true;
            this.state.uploadedCount++;
            this.state.processedCount++;
            this.pushLog({
              level: 'success',
              fileName: resolvedName,
              relativePath: matchedFile?.relativePath || null,
              url: item.url,
              message: 'Tải lên thành công',
            });
          } else {
            const matchedFile = item.fileName
              ? batchFiles.find((file) => file.fileName.toLowerCase() === item.fileName.toLowerCase())
              : null;
            if (matchedFile) {
              matchedNames.add(matchedFile.fileName.toLowerCase());
              this.state.failedFiles.push(matchedFile);
            }
            this.state.failedCount++;
            this.state.processedCount++;
            this.pushLog({
              level: 'error',
              fileName: matchedFile?.fileName || item.fileName || 'Không xác định',
              relativePath: matchedFile?.relativePath || null,
              message: item.error || 'Upload thất bại',
            });
          }
        }

        for (const file of batchFiles) {
          if (!matchedNames.has(file.fileName.toLowerCase())) {
            const alreadyRecorded = this.state.failedFiles.some((f) => f.fullPath === file.fullPath);
            if (!alreadyRecorded && results.length < batchFiles.length) {
              this.state.failedFiles.push(file);
              this.state.failedCount++;
              this.state.processedCount++;
              this.pushLog({
                level: 'error',
                fileName: file.fileName,
                relativePath: file.relativePath,
                message: timedOut ? 'Quá thời gian chờ phản hồi upload từ Haravan' : 'Không nhận được phản hồi xác nhận từ Haravan',
              });
            }
          }
        }

        if (historyDirty) {
          saveUploadHistory(this.historyPath, history);
          this.state.historyCount = Object.keys(history).length;
        }

        this.state.percent = Math.min(
          100,
          Math.round((this.state.processedCount / Math.max(1, this.state.pendingTotal)) * 100),
        );
        this.emitState();

        const hasMoreBatches = i + batchSize < queueFiles.length;
        if (hasMoreBatches && !this.abortFlag && this.batchDelayMs > 0) {
          const stepMs = 250;
          let waited = 0;
          while (waited < this.batchDelayMs && !this.abortFlag) {
            await sleep(Math.min(stepMs, this.batchDelayMs - waited));
            waited += stepMs;
          }
        }
      }

      this.state.percent = 100;
      this.state.status = this.abortFlag ? 'stopped' : 'completed';
      this.state.finishedAt = new Date().toISOString();
      this.pushLog({
        level: this.state.failedCount > 0 ? 'warning' : 'success',
        message: `Hoàn tất! Thành công: ${this.state.uploadedCount}, Thất bại: ${this.state.failedCount}, Bỏ qua: ${this.state.skippedCount}.`,
      });
    } catch (err) {
      this.state.status = 'error';
      this.state.errorCode = err?.code || 'UPLOAD_ERROR';
      this.state.errorMessage = err instanceof Error ? err.message : String(err);
      this.state.finishedAt = new Date().toISOString();
      this.pushLog({
        level: 'error',
        message: this.state.errorMessage,
      });
    } finally {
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
