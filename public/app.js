import { initOrganizerModule } from './organizer.js';

const SETTINGS_KEY = 'haravan.uploader.ui.v1';
const THEME_KEY = 'haravan.uploader.theme.v1';
const WORKSPACE_TAB_KEY = 'haravan.uploader.workspaceTab.v1';

const STATUS_LABELS = {
  idle: 'Sẵn sàng',
  running: 'Đang tải lên',
  waiting_login: 'Chờ đăng nhập',
  stopping: 'Đang dừng…',
  stopped: 'Đã dừng',
  completed: 'Hoàn tất',
  error: 'Có lỗi',
};

const LEVEL_LABELS = {
  info: 'Thông tin',
  success: 'Thành công',
  verified: 'Đã xác minh',
  error: 'Thất bại',
  warning: 'Cảnh báo',
  skip: 'Bỏ qua',
};

const PHASE_LABELS = {
  syncing_sheets: 'Đang đồng bộ lịch sử từ Google Sheets…',
  verifying: 'Đang đối soát server Haravan…',
  retrying: 'Đang tự động thử lại…',
  waiting_network: 'Đang chờ mạng ổn định…',
};

const $ = (id) => document.getElementById(id);

const state = {
  sites: [],
  historySummary: null,
  sheetsStatus: null,
  sheetsScriptCode: null,
  selectedSiteId: '',
  editingSiteId: null,
  scanResult: null,
  job: {
    status: 'idle',
    batchIndex: 0,
    totalBatches: 0,
    total: 0,
    pendingTotal: 0,
    processedCount: 0,
    uploadedCount: 0,
    failedCount: 0,
    skippedCount: 0,
    percent: 0,
    errorCode: null,
    errorMessage: null,
    failedFiles: [],
    latestLogs: [],
    historyCount: 0,
    loginWindowOpen: false,
  },
  activeTab: 'logs',
};

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const idx = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const val = bytes / (1024 ** idx);
  return `${val >= 10 || idx === 0 ? val.toFixed(0) : val.toFixed(1)} ${units[idx]}`;
}

function formatTime(iso) {
  if (!iso) return '';
  try {
    return new Date(iso).toLocaleTimeString('vi-VN', { hour12: false });
  } catch {
    return '';
  }
}

function setNotice(tone, text) {
  const bar = $('notice-bar');
  bar.dataset.tone = tone;
  bar.textContent = text;
}

function loadSettings() {
  try {
    return JSON.parse(localStorage.getItem(SETTINGS_KEY)) || {};
  } catch {
    return {};
  }
}

function persistSettings() {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({
      selectedSiteId: state.selectedSiteId,
      folderPath: $('folder-input').value,
      batchSize: $('batch-size').value,
      skipUploaded: $('chk-skip').checked,
      autoRetryOnError: $('chk-auto-retry').checked,
      headless: $('chk-headless').checked,
    }));
  } catch {
    // ignore
  }
}

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  $('theme-toggle').textContent = theme === 'dark' ? 'Giao diện sáng' : 'Giao diện tối';
  try {
    localStorage.setItem(THEME_KEY, theme);
  } catch {
    // ignore
  }
}

async function apiRequest(url, options = {}) {
  const response = await fetch(url, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
  });
  const payload = await response.json();
  if (!response.ok || !payload.ok) {
    throw new Error(payload.error || `HTTP ${response.status}`);
  }
  return payload;
}

function getShopOrigin(rawUrl) {
  try {
    return new URL(rawUrl).origin.toLowerCase();
  } catch {
    return '';
  }
}

function getEffectiveHistorySummary() {
  if (state.job?.historyByShop) {
    return {
      totalCount: state.job.totalHistoryCount || 0,
      byShop: state.job.historyByShop || {},
      unassigned: state.job.unassignedCdnBuckets || [],
    };
  }
  return state.historySummary || { totalCount: 0, byShop: {}, unassigned: [] };
}

function getSiteStats(site) {
  const summary = getEffectiveHistorySummary();
  const origin = getShopOrigin(site?.url || '');
  const bucket = summary.byShop?.[origin] || null;
  return {
    cdnShopId: site?.cdn_shop_id || bucket?.cdnShopId || null,
    historyCount: bucket?.count || 0,
    unassigned: summary.unassigned || [],
    totalHistoryCount: summary.totalCount || 0,
  };
}

function getActiveSite() {
  return state.sites.find((s) => s.id === state.selectedSiteId)
    || state.sites.find((s) => s.is_default)
    || state.sites[0]
    || { id: '', name: 'Haravan', url: 'https://minhtriet-com-vn.myharavan.com/admin/settings/files' };
}

function renderSiteMeta() {
  const active = getActiveSite();
  const stats = getSiteStats(active);
  const metaEl = $('site-cdn-meta');
  if (!metaEl) return;

  if (stats.cdnShopId) {
    metaEl.className = 'site-cdn-meta site-cdn-linked';
    metaEl.innerHTML = `Mã CDN: <strong>${escapeHtml(stats.cdnShopId)}</strong> · Lịch sử riêng shop này: <strong>${stats.historyCount.toLocaleString('vi-VN')}</strong> ảnh`;
  } else if (stats.unassigned.length > 0) {
    metaEl.className = 'site-cdn-meta site-cdn-warn';
    metaEl.innerHTML = `Chưa gán mã CDN · Phát hiện <strong>${stats.unassigned.length}</strong> kho lịch sử cũ — mở <strong>Quản lý trang</strong> để gán nhanh hoặc tool sẽ tự nhận diện khi chạy.`;
  } else {
    metaEl.className = 'site-cdn-meta';
    metaEl.innerHTML = `Lịch sử shop này: <strong>${stats.historyCount.toLocaleString('vi-VN')}</strong> ảnh · Mã CDN sẽ tự nhận diện khi kết nối Haravan.`;
  }
}

function renderSites() {
  const select = $('site-select');
  select.innerHTML = state.sites.map((site) => {
    const stats = getSiteStats(site);
    const suffix = stats.cdnShopId ? ` · CDN ${stats.cdnShopId}` : '';
    return `<option value="${escapeHtml(site.id)}">${escapeHtml(site.name)}${site.is_default ? ' (Mặc định)' : ''}${escapeHtml(suffix)}</option>`;
  }).join('');

  const active = getActiveSite();
  state.selectedSiteId = active.id;
  select.value = active.id;
  $('site-url-preview').textContent = active.url;
  renderSiteMeta();
  renderSitesModalList();
}

function renderUnassignedCdnBox() {
  const box = $('unassigned-cdn-box');
  if (!box) return;
  const summary = getEffectiveHistorySummary();
  const unassigned = summary.unassigned || [];
  if (!unassigned.length) {
    box.classList.add('hidden');
    box.innerHTML = '';
    return;
  }

  const unlinkedSites = state.sites.filter((s) => !s.cdn_shop_id);
  const candidateSites = unlinkedSites.length ? unlinkedSites : state.sites;
  const optionsHtml = candidateSites
    .map((s) => `<option value="${escapeHtml(s.id)}">${escapeHtml(s.name)}</option>`)
    .join('');

  box.classList.remove('hidden');
  box.innerHTML = `
    <div class="unassigned-cdn-head">
      <strong>Lịch sử ảnh cũ theo mã CDN chưa gán cửa hàng (${unassigned.length})</strong>
      <span>Gán đúng mã CDN vào từng cửa hàng để quét &amp; tránh bỏ qua ảnh chưa upload (hoặc để tool tự nhận diện khi bấm Tải lên).</span>
    </div>
    <div class="unassigned-cdn-list">
      ${unassigned.map((bucket) => `
        <div class="unassigned-cdn-row">
          <div class="unassigned-cdn-info">
            <strong>CDN ${escapeHtml(bucket.cdnShopId)}</strong>
            <small>${bucket.count.toLocaleString('vi-VN')} ảnh${bucket.sampleFileName ? ` · VD: ${escapeHtml(bucket.sampleFileName)}` : ''}</small>
          </div>
          <div class="unassigned-cdn-actions">
            <select class="select-input select-sm" data-bind-select="${escapeHtml(bucket.cdnShopId)}">
              ${optionsHtml}
            </select>
            <button type="button" class="btn btn-sm btn-primary" data-bind-cdn="${escapeHtml(bucket.cdnShopId)}">Gán vào shop</button>
          </div>
        </div>
      `).join('')}
    </div>
  `;
}

function renderSitesModalList() {
  renderUnassignedCdnBox();
  const container = $('sites-list');
  container.innerHTML = state.sites.map((site) => {
    const isActive = site.id === state.selectedSiteId;
    const stats = getSiteStats(site);
    return `
      <div class="site-row">
        <div class="site-row-info">
          <div class="site-row-title">
            <span>${escapeHtml(site.name)}</span>
            ${site.is_default ? '<span class="badge badge-success">Mặc định</span>' : ''}
            ${isActive ? '<span class="badge">Đang chọn</span>' : ''}
            ${stats.cdnShopId ? `<span class="badge badge-verified">CDN ${escapeHtml(stats.cdnShopId)}</span>` : '<span class="badge badge-warning">Chưa có mã CDN</span>'}
            <span class="badge">${stats.historyCount.toLocaleString('vi-VN')} ảnh</span>
          </div>
          <span class="site-row-url">${escapeHtml(site.url)}</span>
        </div>
        <div class="site-row-actions">
          ${!isActive ? `<button type="button" class="btn" data-action="select" data-id="${escapeHtml(site.id)}">Chọn</button>` : ''}
          ${!site.is_default ? `<button type="button" class="btn" data-action="default" data-id="${escapeHtml(site.id)}">Mặc định</button>` : ''}
          <button type="button" class="btn" data-action="edit" data-id="${escapeHtml(site.id)}">Sửa</button>
          <button type="button" class="btn btn-danger" data-action="delete" data-id="${escapeHtml(site.id)}" ${state.sites.length <= 1 ? 'disabled' : ''}>Xóa</button>
        </div>
      </div>
    `;
  }).join('');
}

function renderJob() {
  const job = state.job;
  const isRunning = ['running', 'waiting_login', 'stopping'].includes(job.status);

  $('site-select').disabled = isRunning;
  $('btn-manage-sites').disabled = isRunning;
  $('btn-open-login').disabled = isRunning;
  $('btn-open-login').textContent = job.loginWindowOpen ? 'Cửa sổ đăng nhập đang mở' : 'Đăng nhập Haravan';
  $('folder-input').disabled = isRunning;
  $('btn-pick-folder').disabled = isRunning;
  $('btn-scan').disabled = isRunning || !$('folder-input').value.trim();
  $('batch-size').disabled = isRunning;
  $('chk-skip').disabled = isRunning;
  $('chk-auto-retry').disabled = isRunning;
  $('chk-headless').disabled = isRunning;

  $('btn-start').classList.toggle('hidden', isRunning);
  $('btn-start').disabled = !$('folder-input').value.trim();
  $('btn-stop').classList.toggle('hidden', !isRunning);
  $('btn-stop').disabled = job.status === 'stopping';
  $('btn-stop').textContent = job.status === 'stopping' ? 'Đang dừng sau batch này…' : '■ Dừng an toàn';

  const failedLen = job.failedFiles?.length || 0;
  $('btn-retry').classList.toggle('hidden', isRunning || failedLen === 0);
  $('retry-count').textContent = String(failedLen);

  const activeSite = getActiveSite();
  const activeStats = getSiteStats(activeSite);
  const activeHistoryCount = activeStats.historyCount;

  $('btn-export-csv').disabled = !activeHistoryCount;
  $('btn-export-json').disabled = !activeHistoryCount;
  renderSiteMeta();
  renderSheetsIndicators(isRunning);

  const badge = $('job-status-badge');
  badge.textContent = STATUS_LABELS[job.status] || job.status;
  badge.className = 'badge';
  if (job.status === 'completed') badge.classList.add('badge-success');
  else if (job.status === 'error') badge.classList.add('badge-error');
  else if (job.status === 'waiting_login' || job.status === 'stopping') badge.classList.add('badge-warning');

  const loginAlert = $('login-alert');
  loginAlert.classList.toggle('hidden', job.errorCode !== 'NEED_LOGIN');
  if (job.errorCode === 'NEED_LOGIN' && job.errorMessage) {
    $('login-alert-text').textContent = job.errorMessage;
  }

  const totalDisplay = job.total || state.scanResult?.totalFiles || 0;
  const skippedDisplay = job.skippedCount || (job.status === 'idle' ? (state.scanResult?.uploadedCount || 0) : 0);

  $('m-total').textContent = totalDisplay.toLocaleString('vi-VN');
  $('m-uploaded').textContent = (job.uploadedCount || 0).toLocaleString('vi-VN');
  const mFailed = $('m-failed');
  mFailed.textContent = (job.failedCount || 0).toLocaleString('vi-VN');
  mFailed.classList.toggle('text-error', Boolean(job.failedCount));
  $('m-skipped').textContent = skippedDisplay.toLocaleString('vi-VN');

  const phaseText = isRunning && job.phase && PHASE_LABELS[job.phase]
    ? ` · <strong>${escapeHtml(PHASE_LABELS[job.phase])}</strong>`
    : '';
  const verifiedPart = job.verifiedCount > 0
    ? ` · Xác minh server: <strong>${job.verifiedCount.toLocaleString('vi-VN')}</strong>`
    : '';
  const totalAllPart = activeStats.totalHistoryCount > activeHistoryCount
    ? ` (tổng ${activeStats.totalHistoryCount.toLocaleString('vi-VN')} tất cả shop)`
    : '';
  $('progress-batch').innerHTML = `${job.totalBatches > 0 ? `Batch ${job.batchIndex} / ${job.totalBatches}` : 'Chưa có batch đang chạy'}${phaseText}${verifiedPart} · Lịch sử shop <strong>${escapeHtml(activeSite.name)}</strong>: <strong>${activeHistoryCount.toLocaleString('vi-VN')}</strong> URL${escapeHtml(totalAllPart)}`;
  $('progress-count').textContent = `${(job.processedCount || 0).toLocaleString('vi-VN')} / ${(job.pendingTotal || 0).toLocaleString('vi-VN')} (${job.percent || 0}%)`;
  $('progress-fill').style.width = `${job.percent || 0}%`;

  const logs = job.latestLogs || [];
  $('tab-logs-count').textContent = String(logs.length);
  $('logs-empty').classList.toggle('hidden', logs.length > 0);
  $('logs-table').classList.toggle('hidden', logs.length === 0);

  $('logs-tbody').innerHTML = logs.map((log) => {
    const levelClass = log.level === 'success'
      ? 'badge-success'
      : log.level === 'verified'
        ? 'badge-verified'
        : log.level === 'error'
          ? 'badge-error'
          : log.level === 'warning'
            ? 'badge-warning'
            : '';
    const showNote = Boolean(log.url && log.message && log.message !== 'Tải lên thành công');
    const detailCell = log.url
      ? `<div class="cdn-cell">
           <a class="cdn-link" href="${escapeHtml(log.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(log.url)}</a>
           <button type="button" class="copy-btn" data-copy="${escapeHtml(log.url)}">Copy</button>
         </div>${showNote ? `<small class="log-note">${escapeHtml(log.message)}</small>` : ''}`
      : escapeHtml(log.message);

    return `
      <tr>
        <td>
          <strong>${escapeHtml(log.fileName || 'Hệ thống')}</strong>
          <small>${escapeHtml(formatTime(log.timestamp))}${log.relativePath && log.relativePath !== log.fileName ? ` · ${escapeHtml(log.relativePath)}` : ''}</small>
        </td>
        <td><span class="badge ${levelClass}">${escapeHtml(LEVEL_LABELS[log.level] || log.level)}</span></td>
        <td>${detailCell}</td>
      </tr>
    `;
  }).join('');
}

function renderScanResult() {
  const data = state.scanResult;
  $('scan-summary').classList.toggle('hidden', !data);
  if (!data) return;

  $('scan-total').textContent = data.totalFiles.toLocaleString('vi-VN');
  $('scan-uploaded').textContent = data.uploadedCount.toLocaleString('vi-VN');
  $('scan-pending').textContent = data.pendingCount.toLocaleString('vi-VN');
  $('tab-scanned-count').textContent = String(data.totalFiles);

  const otherEl = $('scan-other-shops');
  if (otherEl) {
    if (data.inOtherShopsCount > 0) {
      otherEl.classList.remove('hidden');
      otherEl.textContent = `ℹ Có ${data.inOtherShopsCount.toLocaleString('vi-VN')} ảnh đã tải ở shop khác nhưng chưa tải lên shop này — sẽ không bị bỏ qua.`;
    } else {
      otherEl.classList.add('hidden');
    }
  }

  const dupEl = $('scan-duplicates');
  if (data.duplicateNames?.length) {
    dupEl.classList.remove('hidden');
    dupEl.textContent = `⚠ Phát hiện ${data.duplicateNames.length} tên file trùng ở thư mục con (ví dụ: ${data.duplicateNames[0].fileName}).`;
  } else {
    dupEl.classList.add('hidden');
  }

  const files = data.previewFiles || [];
  $('scanned-empty').classList.toggle('hidden', files.length > 0);
  $('scanned-table').classList.toggle('hidden', files.length === 0);
  $('scanned-tbody').innerHTML = files.map((file) => `
    <tr>
      <td>
        <strong>${escapeHtml(file.fileName)}</strong>
        <small>${escapeHtml(file.relativePath)}</small>
      </td>
      <td>${escapeHtml(formatBytes(file.size))}</td>
      <td>
        ${file.uploaded
          ? `<div class="cdn-cell"><span class="badge badge-success">Đã tải (shop này)</span>${file.cdnUrl ? `<a class="cdn-link" href="${escapeHtml(file.cdnUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(file.cdnUrl)}</a>` : ''}</div>`
          : `<div class="cdn-cell"><span class="badge">Chờ tải lên</span>${file.otherShopsCount > 0 ? `<span class="badge badge-verified">Đã có ở ${file.otherShopsCount} shop khác</span>` : ''}</div>`}
      </td>
    </tr>
  `).join('');

  renderJob();
}

async function loadSites() {
  const data = await apiRequest('/api/haravan/sites');
  state.sites = data.sites || [];
  if (data.historySummary) state.historySummary = data.historySummary;
  renderSites();
}

async function loadSheetsStatus() {
  try {
    const data = await apiRequest('/api/haravan/sheets/status');
    state.sheetsStatus = data;
    renderSheetsIndicators(['running', 'waiting_login', 'stopping'].includes(state.job.status));
    if (!$('sheets-modal').classList.contains('hidden')) {
      renderSheetsModal();
    }
  } catch {
    // ignore
  }
}

function renderSheetsIndicators(isRunning = false) {
  const status = state.sheetsStatus;
  const enabled = Boolean(status?.enabled || state.job?.sheetsEnabled);
  const pendingBatches = status ? (status.pendingBatches || 0) : (state.job?.sheetsPendingBatches || 0);

  const quickPullBtn = $('btn-sheets-quick-pull');
  if (quickPullBtn) {
    quickPullBtn.classList.toggle('hidden', !enabled);
    quickPullBtn.disabled = isRunning;
  }

  const pillBadge = $('sheets-pill-badge');
  if (pillBadge) {
    if (pendingBatches > 0) {
      pillBadge.classList.remove('hidden');
      pillBadge.textContent = String(pendingBatches);
      pillBadge.title = `${pendingBatches} batch đang chờ đẩy bù lên Google Sheets`;
    } else {
      pillBadge.classList.add('hidden');
    }
  }

  const modalBtn = $('btn-sheets-modal');
  if (modalBtn) {
    modalBtn.classList.toggle('btn-sheets-active', enabled);
  }
}

function setSheetsFormMsg(tone, text) {
  const el = $('sheets-form-msg');
  if (!el) return;
  if (!text) {
    el.classList.add('hidden');
    el.textContent = '';
    return;
  }
  el.className = `sheets-form-msg sheets-msg-${tone}`;
  el.textContent = text;
  el.classList.remove('hidden');
}

function renderSheetsModal() {
  const status = state.sheetsStatus;
  const cfg = status?.config || {};
  $('sheets-enabled').checked = Boolean(cfg.enabled);
  $('sheets-url').value = cfg.webAppUrl || '';
  $('sheets-token').value = cfg.secretToken || '';
  $('sheets-machine').value = cfg.machineName || '';
  $('sheets-auto-pull').checked = cfg.autoPullBeforeUpload !== false;
  $('sheets-auto-push').checked = cfg.autoPushBatch !== false;
  $('sheets-push-failed').checked = cfg.pushFailedRows !== false;

  const banner = $('sheets-status-banner');
  if (status?.enabled) {
    const sheetLink = cfg.spreadsheetUrl
      ? ` · <a href="${escapeHtml(cfg.spreadsheetUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(cfg.spreadsheetName || 'Mở Google Sheet')}</a>`
      : (cfg.spreadsheetName ? ` · <strong>${escapeHtml(cfg.spreadsheetName)}</strong>` : '');
    const syncInfo = cfg.lastSyncAt ? ` · Đồng bộ gần nhất: ${escapeHtml(formatTime(cfg.lastSyncAt))}` : '';
    const errInfo = status.lastError ? `<div class="sheets-err-line">Lỗi gần nhất: ${escapeHtml(status.lastError)}</div>` : '';
    banner.className = 'sheets-banner sheets-banner-ok';
    banner.innerHTML = `<strong>Đang bật đồng bộ 2 chiều</strong>${sheetLink}${syncInfo}${errInfo}`;
  } else {
    banner.className = 'sheets-banner';
    banner.textContent = cfg.webAppUrl
      ? 'Đã lưu URL Google Apps Script nhưng đang tắt đồng bộ. Bật checkbox bên dưới để tự động đồng bộ.'
      : 'Chưa cấu hình Google Sheets. Mở hướng dẫn 3 phút bên dưới để lấy URL Web App Apps Script.';
  }

  const pendingBatches = status?.pendingBatches || 0;
  const flushBtn = $('btn-sheets-flush');
  flushBtn.classList.toggle('hidden', pendingBatches === 0);
  $('sheets-pending-count').textContent = String(pendingBatches);

  const actionsEnabled = Boolean(status?.enabled);
  $('btn-sheets-pull-shop').disabled = !actionsEnabled;
  $('btn-sheets-pull-all').disabled = !actionsEnabled;
  $('btn-sheets-push-shop').disabled = !actionsEnabled;
  $('btn-sheets-push-all').disabled = !actionsEnabled;
}

async function ensureAppsScriptLoaded() {
  if (state.sheetsScriptCode) return state.sheetsScriptCode;
  try {
    const data = await apiRequest('/api/haravan/sheets/script');
    state.sheetsScriptCode = data.code || '';
    $('sheets-script-preview').textContent = state.sheetsScriptCode;
  } catch (err) {
    $('sheets-script-preview').textContent = `Không tải được mã mẫu: ${err.message}`;
  }
  return state.sheetsScriptCode;
}

async function pullFromGoogleSheets(scope = 'shop', triggerBtn = null) {
  const activeSite = getActiveSite();
  const prevText = triggerBtn?.textContent;
  if (triggerBtn) {
    triggerBtn.disabled = true;
    triggerBtn.textContent = 'Đang kéo từ Sheet…';
  }
  try {
    const data = await apiRequest('/api/haravan/sheets/pull', {
      method: 'POST',
      body: JSON.stringify({
        scope,
        shopUrl: activeSite.url,
        shopName: activeSite.name,
      }),
    });
    if (data.sites) state.sites = data.sites;
    if (data.historySummary) state.historySummary = data.historySummary;
    if (data.sheetsStatus) state.sheetsStatus = data.sheetsStatus;
    renderSites();
    renderJob();
    if (!$('sheets-modal').classList.contains('hidden')) {
      renderSheetsModal();
    }
    const msg = `Đã kéo ${data.fetchedCount.toLocaleString('vi-VN')} dòng từ Google Sheets (+${data.addedCount.toLocaleString('vi-VN')} ảnh mới, cập nhật ${data.updatedCount.toLocaleString('vi-VN')}).`;
    setSheetsFormMsg('success', msg);
    setNotice('success', msg);
    if ($('folder-input').value.trim() && state.scanResult) {
      await scanFolder();
    }
  } catch (err) {
    setSheetsFormMsg('error', err.message);
    setNotice('error', `Kéo từ Google Sheets thất bại: ${err.message}`);
  } finally {
    if (triggerBtn) {
      triggerBtn.textContent = prevText;
      triggerBtn.disabled = false;
    }
    renderSheetsIndicators(['running', 'waiting_login', 'stopping'].includes(state.job.status));
  }
}

async function scanFolder(overridePath) {
  const folderPath = typeof overridePath === 'string' ? overridePath : $('folder-input').value;
  const activeSite = getActiveSite();
  $('btn-scan').disabled = true;
  $('btn-scan').textContent = 'Đang quét…';
  try {
    const data = await apiRequest('/api/haravan/scan', {
      method: 'POST',
      body: JSON.stringify({
        folderPath,
        skipUploaded: $('chk-skip').checked,
        shopUrl: activeSite.url,
      }),
    });
    state.scanResult = data;
    renderScanResult();
    const otherMsg = data.inOtherShopsCount > 0
      ? ` · ${data.inOtherShopsCount.toLocaleString('vi-VN')} ảnh mới với shop này (đã có ở shop khác)`
      : '';
    setNotice('success', `[${activeSite.name}] Quét thấy ${data.totalFiles.toLocaleString('vi-VN')} ảnh (${data.uploadedCount.toLocaleString('vi-VN')} đã tải lên shop này, ${data.pendingCount.toLocaleString('vi-VN')} ảnh cần tải${otherMsg}).`);
  } catch (err) {
    setNotice('error', err.message);
  } finally {
    $('btn-scan').textContent = 'Quét thư mục';
    renderJob();
  }
}

function switchWorkspaceTab(tab) {
  const isUpload = tab !== 'organizer';
  $('ws-tab-upload').classList.toggle('active', isUpload);
  $('ws-tab-upload').setAttribute('aria-selected', String(isUpload));
  $('ws-tab-organizer').classList.toggle('active', !isUpload);
  $('ws-tab-organizer').setAttribute('aria-selected', String(!isUpload));
  $('workspace-upload').classList.toggle('hidden', !isUpload);
  $('workspace-organizer').classList.toggle('hidden', isUpload);
  try {
    localStorage.setItem(WORKSPACE_TAB_KEY, isUpload ? 'upload' : 'organizer');
  } catch {
    // ignore
  }
}

function switchTab(tab) {
  state.activeTab = tab;
  $('tab-logs').classList.toggle('active', tab === 'logs');
  $('tab-logs').setAttribute('aria-selected', String(tab === 'logs'));
  $('tab-scanned').classList.toggle('active', tab === 'scanned');
  $('tab-scanned').setAttribute('aria-selected', String(tab === 'scanned'));
  $('view-logs').classList.toggle('hidden', tab !== 'logs');
  $('view-scanned').classList.toggle('hidden', tab !== 'scanned');
}

function resetSiteForm() {
  state.editingSiteId = null;
  $('site-name-input').value = '';
  $('site-url-input').value = '';
  if ($('site-cdn-input')) $('site-cdn-input').value = '';
  $('site-default-input').checked = false;
  $('btn-save-site').textContent = '+ Thêm trang';
  $('btn-cancel-edit').classList.add('hidden');
  $('site-form-error').classList.add('hidden');
}

function connectStream() {
  const es = new EventSource('/api/haravan/upload/stream');
  es.onmessage = (event) => {
    try {
      state.job = JSON.parse(event.data);
      if (state.job?.historyByShop) {
        state.historySummary = {
          totalCount: state.job.totalHistoryCount || 0,
          byShop: state.job.historyByShop,
          unassigned: state.job.unassignedCdnBuckets || [],
        };
      }
      $('connection-pill').classList.remove('conn-offline');
      $('connection-text').textContent = 'Đã kết nối cục bộ';
      renderJob();
      if (!$('sites-modal').classList.contains('hidden')) {
        renderSitesModalList();
      }
    } catch {
      // ignore
    }
  };
  es.onerror = () => {
    $('connection-pill').classList.add('conn-offline');
    $('connection-text').textContent = 'Mất kết nối server';
  };
}

function bindEvents() {
  $('theme-toggle').addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    applyTheme(next);
  });

  $('ws-tab-upload').addEventListener('click', () => switchWorkspaceTab('upload'));
  $('ws-tab-organizer').addEventListener('click', () => switchWorkspaceTab('organizer'));

  $('site-select').addEventListener('change', async (e) => {
    state.selectedSiteId = e.target.value;
    const active = getActiveSite();
    $('site-url-preview').textContent = active.url;
    persistSettings();
    renderSiteMeta();
    renderJob();
    if ($('folder-input').value.trim() && state.scanResult) {
      await scanFolder();
    }
  });

  $('folder-input').addEventListener('input', () => {
    persistSettings();
    renderJob();
  });
  $('batch-size').addEventListener('change', persistSettings);
  $('chk-skip').addEventListener('change', persistSettings);
  $('chk-auto-retry').addEventListener('change', persistSettings);
  $('chk-headless').addEventListener('change', persistSettings);

  $('btn-open-login').addEventListener('click', async () => {
    const site = getActiveSite();
    $('btn-open-login').disabled = true;
    try {
      await apiRequest('/api/haravan/open-login', {
        method: 'POST',
        body: JSON.stringify({ shopUrl: site.url }),
      });
      setNotice('success', `Đã mở trình duyệt tới ${site.name}. Đăng nhập xong hãy đóng cửa sổ trình duyệt đó để lưu session.`);
    } catch (err) {
      setNotice('error', err.message);
    } finally {
      renderJob();
    }
  });

  $('btn-pick-folder').addEventListener('click', async () => {
    $('btn-pick-folder').disabled = true;
    $('btn-pick-folder').textContent = 'Đang mở…';
    try {
      const data = await apiRequest('/api/haravan/pick-folder', {
        method: 'POST',
        body: JSON.stringify({ initialPath: $('folder-input').value }),
      });
      if (!data.cancelled && data.folderPath) {
        $('folder-input').value = data.folderPath;
        persistSettings();
        await scanFolder(data.folderPath);
      }
    } catch (err) {
      setNotice('error', err.message);
    } finally {
      $('btn-pick-folder').textContent = 'Chọn từ máy';
      renderJob();
    }
  });

  $('btn-scan').addEventListener('click', () => scanFolder());

  const startUpload = async (retryFailedOnly) => {
    const site = getActiveSite();
    try {
      const data = await apiRequest('/api/haravan/upload/start', {
        method: 'POST',
        body: JSON.stringify({
          shopUrl: site.url,
          folderPath: $('folder-input').value,
          batchSize: Number($('batch-size').value) || 25,
          skipUploaded: $('chk-skip').checked,
          autoRetry: $('chk-auto-retry').checked,
          headless: $('chk-headless').checked,
          retryFailedOnly,
        }),
      });
      if (data.state) state.job = data.state;
      switchTab('logs');
      renderJob();
      setNotice('info', retryFailedOnly ? `Đang tải lại các file lỗi lên ${site.name}…` : `Đã bắt đầu upload ảnh lên ${site.name}.`);
    } catch (err) {
      setNotice('error', err.message);
    }
  };

  $('btn-start').addEventListener('click', () => startUpload(false));
  $('btn-retry').addEventListener('click', () => startUpload(true));

  $('btn-stop').addEventListener('click', async () => {
    try {
      const data = await apiRequest('/api/haravan/upload/stop', { method: 'POST' });
      if (data.state) state.job = data.state;
      renderJob();
      setNotice('info', 'Đã gửi lệnh dừng. Sẽ dừng an toàn sau batch hiện tại.');
    } catch (err) {
      setNotice('error', err.message);
    }
  });

  $('btn-export-csv').addEventListener('click', () => {
    const active = getActiveSite();
    window.open(`/api/haravan/upload/export?format=csv&shopUrl=${encodeURIComponent(active.url)}`, '_blank', 'noopener');
  });
  $('btn-export-json').addEventListener('click', () => {
    const active = getActiveSite();
    window.open(`/api/haravan/upload/export?format=json&shopUrl=${encodeURIComponent(active.url)}`, '_blank', 'noopener');
  });

  $('tab-logs').addEventListener('click', () => switchTab('logs'));
  $('tab-scanned').addEventListener('click', () => switchTab('scanned'));

  $('logs-tbody').addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-copy]');
    if (!btn) return;
    try {
      await navigator.clipboard.writeText(btn.dataset.copy);
      btn.textContent = 'Đã copy';
      setTimeout(() => { btn.textContent = 'Copy'; }, 1400);
    } catch {
      // ignore
    }
  });

  // Sites Modal
  const openModal = () => {
    resetSiteForm();
    renderSitesModalList();
    $('sites-modal').classList.remove('hidden');
  };
  const closeModal = () => $('sites-modal').classList.add('hidden');

  $('btn-manage-sites').addEventListener('click', openModal);
  $('btn-close-modal').addEventListener('click', closeModal);
  $('sites-modal').addEventListener('click', (e) => {
    if (e.target === $('sites-modal')) closeModal();
  });
  $('btn-cancel-edit').addEventListener('click', resetSiteForm);

  $('site-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = $('site-form-error');
    errEl.classList.add('hidden');
    const cdnRaw = $('site-cdn-input') ? $('site-cdn-input').value.trim() : '';
    const body = {
      name: $('site-name-input').value,
      url: $('site-url-input').value,
      isDefault: $('site-default-input').checked,
      ...(cdnRaw || state.editingSiteId ? { cdnShopId: cdnRaw || null } : {}),
    };
    try {
      const data = state.editingSiteId
        ? await apiRequest(`/api/haravan/sites/${encodeURIComponent(state.editingSiteId)}`, { method: 'PUT', body: JSON.stringify(body) })
        : await apiRequest('/api/haravan/sites', { method: 'POST', body: JSON.stringify(body) });
      state.sites = data.sites;
      if (data.historySummary) state.historySummary = data.historySummary;
      if (data.site?.id) state.selectedSiteId = data.site.id;
      persistSettings();
      renderSites();
      renderJob();
      resetSiteForm();
      if (data.claimedCount > 0) {
        setNotice('success', `Đã lưu trang ${data.site?.name || ''} và ghép ${data.claimedCount.toLocaleString('vi-VN')} ảnh lịch sử theo mã CDN.`);
      }
      if ($('folder-input').value.trim() && state.scanResult) {
        await scanFolder();
      }
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    }
  });

  if ($('unassigned-cdn-box')) {
    $('unassigned-cdn-box').addEventListener('click', async (e) => {
      const btn = e.target.closest('button[data-bind-cdn]');
      if (!btn) return;
      const cdnShopId = btn.dataset.bindCdn;
      const selectEl = $('unassigned-cdn-box').querySelector(`select[data-bind-select="${CSS.escape(cdnShopId)}"]`);
      const siteId = selectEl?.value;
      if (!siteId) return;

      const errEl = $('site-form-error');
      errEl.classList.add('hidden');
      btn.disabled = true;
      try {
        const data = await apiRequest(`/api/haravan/sites/${encodeURIComponent(siteId)}/bind-cdn`, {
          method: 'POST',
          body: JSON.stringify({ cdnShopId }),
        });
        state.sites = data.sites;
        if (data.historySummary) state.historySummary = data.historySummary;
        renderSites();
        renderJob();
        setNotice('success', `Đã gán CDN ${cdnShopId} cho cửa hàng "${data.site?.name || ''}" (${(data.claimedCount || 0).toLocaleString('vi-VN')} ảnh lịch sử đã được phân loại).`);
        if ($('folder-input').value.trim() && state.scanResult) {
          await scanFolder();
        }
      } catch (err) {
        errEl.textContent = err.message;
        errEl.classList.remove('hidden');
      } finally {
        btn.disabled = false;
      }
    });
  }

  $('sites-list').addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-action]');
    if (!btn) return;
    const { action, id } = btn.dataset;
    const site = state.sites.find((s) => s.id === id);
    if (!site) return;

    if (action === 'select') {
      state.selectedSiteId = id;
      persistSettings();
      renderSites();
      renderJob();
      closeModal();
      if ($('folder-input').value.trim() && state.scanResult) {
        await scanFolder();
      }
      return;
    }

    if (action === 'edit') {
      state.editingSiteId = id;
      $('site-name-input').value = site.name;
      $('site-url-input').value = site.url;
      if ($('site-cdn-input')) $('site-cdn-input').value = site.cdn_shop_id || '';
      $('site-default-input').checked = Boolean(site.is_default);
      $('btn-save-site').textContent = 'Lưu thay đổi';
      $('btn-cancel-edit').classList.remove('hidden');
      return;
    }

    const errEl = $('site-form-error');
    errEl.classList.add('hidden');
    try {
      if (action === 'default') {
        const data = await apiRequest(`/api/haravan/sites/${encodeURIComponent(id)}`, {
          method: 'PUT',
          body: JSON.stringify({ isDefault: true }),
        });
        state.sites = data.sites;
        if (data.historySummary) state.historySummary = data.historySummary;
        renderSites();
      } else if (action === 'delete') {
        const data = await apiRequest(`/api/haravan/sites/${encodeURIComponent(id)}`, { method: 'DELETE' });
        state.sites = data.sites;
        if (data.historySummary) state.historySummary = data.historySummary;
        if (state.editingSiteId === id) resetSiteForm();
        renderSites();
      }
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    }
  });

  // Google Sheets Modal & 2-Way Sync
  const openSheetsModal = async () => {
    setSheetsFormMsg('', '');
    await loadSheetsStatus();
    renderSheetsModal();
    $('sheets-modal').classList.remove('hidden');
    ensureAppsScriptLoaded();
  };
  const closeSheetsModal = () => $('sheets-modal').classList.add('hidden');

  $('btn-sheets-modal').addEventListener('click', openSheetsModal);
  $('btn-close-sheets-modal').addEventListener('click', closeSheetsModal);
  $('sheets-modal').addEventListener('click', (e) => {
    if (e.target === $('sheets-modal')) closeSheetsModal();
  });

  $('btn-sheets-quick-pull').addEventListener('click', () => {
    pullFromGoogleSheets('shop', $('btn-sheets-quick-pull'));
  });

  $('btn-sheets-test').addEventListener('click', async () => {
    const btn = $('btn-sheets-test');
    btn.disabled = true;
    btn.textContent = 'Đang kiểm tra…';
    setSheetsFormMsg('', '');
    try {
      const data = await apiRequest('/api/haravan/sheets/test', {
        method: 'POST',
        body: JSON.stringify({
          webAppUrl: $('sheets-url').value.trim(),
          secretToken: $('sheets-token').value.trim(),
        }),
      });
      if (data.status) state.sheetsStatus = data.status;
      setSheetsFormMsg('success', `Kết nối thành công tới file "${data.spreadsheetName || 'Google Sheet'}" (${(data.sheets || []).length} tab).`);
    } catch (err) {
      setSheetsFormMsg('error', err.message);
    } finally {
      btn.disabled = false;
      btn.textContent = 'Kiểm tra kết nối';
    }
  });

  $('sheets-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    setSheetsFormMsg('', '');
    try {
      const data = await apiRequest('/api/haravan/sheets/config', {
        method: 'PUT',
        body: JSON.stringify({
          enabled: $('sheets-enabled').checked,
          webAppUrl: $('sheets-url').value.trim(),
          secretToken: $('sheets-token').value.trim(),
          machineName: $('sheets-machine').value.trim(),
          autoPullBeforeUpload: $('sheets-auto-pull').checked,
          autoPushBatch: $('sheets-auto-push').checked,
          pushFailedRows: $('sheets-push-failed').checked,
        }),
      });
      state.sheetsStatus = data;
      renderSheetsModal();
      renderSheetsIndicators(['running', 'waiting_login', 'stopping'].includes(state.job.status));
      setSheetsFormMsg('success', 'Đã lưu cấu hình đồng bộ Google Sheets.');
      setNotice('success', data.enabled ? 'Đã bật đồng bộ 2 chiều Google Sheets.' : 'Đã lưu cấu hình Google Sheets (đang tắt).');
    } catch (err) {
      setSheetsFormMsg('error', err.message);
    }
  });

  $('btn-sheets-pull-shop').addEventListener('click', () => pullFromGoogleSheets('shop', $('btn-sheets-pull-shop')));
  $('btn-sheets-pull-all').addEventListener('click', () => pullFromGoogleSheets('all', $('btn-sheets-pull-all')));

  const pushLocalToSheets = async (scope, triggerBtn) => {
    const activeSite = getActiveSite();
    const prevText = triggerBtn.textContent;
    triggerBtn.disabled = true;
    triggerBtn.textContent = 'Đang đẩy lên Sheet…';
    setSheetsFormMsg('', '');
    try {
      const data = await apiRequest('/api/haravan/sheets/push-local', {
        method: 'POST',
        body: JSON.stringify({
          scope,
          shopUrl: activeSite.url,
          shopName: activeSite.name,
        }),
      });
      if (data.sheetsStatus) state.sheetsStatus = data.sheetsStatus;
      renderSheetsModal();
      renderSheetsIndicators(['running', 'waiting_login', 'stopping'].includes(state.job.status));
      const msg = `Đã đẩy ${data.totalRows.toLocaleString('vi-VN')} dòng lên Google Sheets (thêm mới ${data.inserted.toLocaleString('vi-VN')}, cập nhật ${data.updated.toLocaleString('vi-VN')}).`;
      setSheetsFormMsg('success', msg);
      setNotice('success', msg);
    } catch (err) {
      setSheetsFormMsg('error', err.message);
      setNotice('error', `Đẩy lên Google Sheets thất bại: ${err.message}`);
    } finally {
      triggerBtn.textContent = prevText;
      triggerBtn.disabled = false;
    }
  };

  $('btn-sheets-push-shop').addEventListener('click', () => pushLocalToSheets('shop', $('btn-sheets-push-shop')));
  $('btn-sheets-push-all').addEventListener('click', () => pushLocalToSheets('all', $('btn-sheets-push-all')));

  $('btn-sheets-flush').addEventListener('click', async () => {
    const btn = $('btn-sheets-flush');
    btn.disabled = true;
    try {
      const data = await apiRequest('/api/haravan/sheets/flush', { method: 'POST', body: '{}' });
      if (data.sheetsStatus) state.sheetsStatus = data.sheetsStatus;
      renderSheetsModal();
      renderSheetsIndicators(['running', 'waiting_login', 'stopping'].includes(state.job.status));
      setSheetsFormMsg(data.ok ? 'success' : 'error', data.ok
        ? `Đã đẩy bù thành công ${data.flushed} batch từ hàng đợi offline.`
        : `Đã đẩy ${data.flushed} batch, còn ${data.remaining} batch lỗi: ${data.error || ''}`);
    } catch (err) {
      setSheetsFormMsg('error', err.message);
    } finally {
      btn.disabled = false;
    }
  });

  $('btn-copy-script').addEventListener('click', async () => {
    const code = await ensureAppsScriptLoaded();
    if (!code) return;
    try {
      await navigator.clipboard.writeText(code);
      const btn = $('btn-copy-script');
      btn.textContent = '✓ Đã copy mã Code.gs';
      setTimeout(() => { btn.textContent = '📋 Copy toàn bộ mã Code.gs'; }, 1800);
    } catch {
      setSheetsFormMsg('error', 'Không tự copy được, bạn hãy bôi đen mã ở khung bên dưới để copy.');
    }
  });
}

async function init() {
  const savedTheme = localStorage.getItem(THEME_KEY) || 'light';
  applyTheme(savedTheme);

  const saved = loadSettings();
  if (saved.selectedSiteId) state.selectedSiteId = saved.selectedSiteId;
  if (saved.folderPath) $('folder-input').value = saved.folderPath;
  if (saved.batchSize) $('batch-size').value = saved.batchSize;
  if (typeof saved.skipUploaded === 'boolean') $('chk-skip').checked = saved.skipUploaded;
  if (typeof saved.autoRetryOnError === 'boolean') $('chk-auto-retry').checked = saved.autoRetryOnError;
  if (typeof saved.headless === 'boolean') $('chk-headless').checked = saved.headless;

  bindEvents();
  const savedWorkspaceTab = localStorage.getItem(WORKSPACE_TAB_KEY) || 'upload';
  switchWorkspaceTab(savedWorkspaceTab);

  initOrganizerModule({
    apiRequest,
    setNotice,
    onSendToUpload: async (folderPath) => {
      switchWorkspaceTab('upload');
      $('folder-input').value = folderPath;
      persistSettings();
      renderJob();
      await scanFolder(folderPath);
    },
  });

  await loadSites();
  await loadSheetsStatus();
  renderJob();
  connectStream();
}

init();
