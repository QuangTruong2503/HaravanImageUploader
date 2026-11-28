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
  error: 'Thất bại',
  warning: 'Cảnh báo',
  skip: 'Bỏ qua',
};

const $ = (id) => document.getElementById(id);

const state = {
  sites: [],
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

function getActiveSite() {
  return state.sites.find((s) => s.id === state.selectedSiteId)
    || state.sites.find((s) => s.is_default)
    || state.sites[0]
    || { id: '', name: 'Haravan', url: 'https://minhtriet-com-vn.myharavan.com/admin/settings/files' };
}

function renderSites() {
  const select = $('site-select');
  select.innerHTML = state.sites.map((site) => (
    `<option value="${escapeHtml(site.id)}">${escapeHtml(site.name)}${site.is_default ? ' (Mặc định)' : ''}</option>`
  )).join('');

  const active = getActiveSite();
  state.selectedSiteId = active.id;
  select.value = active.id;
  $('site-url-preview').textContent = active.url;
  renderSitesModalList();
}

function renderSitesModalList() {
  const container = $('sites-list');
  container.innerHTML = state.sites.map((site) => {
    const isActive = site.id === state.selectedSiteId;
    return `
      <div class="site-row">
        <div class="site-row-info">
          <div class="site-row-title">
            <span>${escapeHtml(site.name)}</span>
            ${site.is_default ? '<span class="badge badge-success">Mặc định</span>' : ''}
            ${isActive ? '<span class="badge">Đang chọn</span>' : ''}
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
  $('chk-headless').disabled = isRunning;

  $('btn-start').classList.toggle('hidden', isRunning);
  $('btn-start').disabled = !$('folder-input').value.trim();
  $('btn-stop').classList.toggle('hidden', !isRunning);
  $('btn-stop').disabled = job.status === 'stopping';
  $('btn-stop').textContent = job.status === 'stopping' ? 'Đang dừng sau batch này…' : '■ Dừng an toàn';

  const failedLen = job.failedFiles?.length || 0;
  $('btn-retry').classList.toggle('hidden', isRunning || failedLen === 0);
  $('retry-count').textContent = String(failedLen);

  $('btn-export-csv').disabled = !job.historyCount;
  $('btn-export-json').disabled = !job.historyCount;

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

  $('progress-batch').innerHTML = `${job.totalBatches > 0 ? `Batch ${job.batchIndex} / ${job.totalBatches}` : 'Chưa có batch đang chạy'} · Lịch sử đã lưu: <strong>${(job.historyCount || 0).toLocaleString('vi-VN')}</strong> URL`;
  $('progress-count').textContent = `${(job.processedCount || 0).toLocaleString('vi-VN')} / ${(job.pendingTotal || 0).toLocaleString('vi-VN')} (${job.percent || 0}%)`;
  $('progress-fill').style.width = `${job.percent || 0}%`;

  const logs = job.latestLogs || [];
  $('tab-logs-count').textContent = String(logs.length);
  $('logs-empty').classList.toggle('hidden', logs.length > 0);
  $('logs-table').classList.toggle('hidden', logs.length === 0);

  $('logs-tbody').innerHTML = logs.map((log) => {
    const levelClass = log.level === 'success' ? 'badge-success' : log.level === 'error' ? 'badge-error' : log.level === 'warning' ? 'badge-warning' : '';
    const detailCell = log.url
      ? `<div class="cdn-cell">
           <a class="cdn-link" href="${escapeHtml(log.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(log.url)}</a>
           <button type="button" class="copy-btn" data-copy="${escapeHtml(log.url)}">Copy</button>
         </div>`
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
          ? `<div class="cdn-cell"><span class="badge badge-success">Đã tải</span>${file.cdnUrl ? `<a class="cdn-link" href="${escapeHtml(file.cdnUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(file.cdnUrl)}</a>` : ''}</div>`
          : '<span class="badge">Chờ tải lên</span>'}
      </td>
    </tr>
  `).join('');

  renderJob();
}

async function loadSites() {
  const data = await apiRequest('/api/haravan/sites');
  state.sites = data.sites || [];
  renderSites();
}

async function scanFolder(overridePath) {
  const folderPath = typeof overridePath === 'string' ? overridePath : $('folder-input').value;
  $('btn-scan').disabled = true;
  $('btn-scan').textContent = 'Đang quét…';
  try {
    const data = await apiRequest('/api/haravan/scan', {
      method: 'POST',
      body: JSON.stringify({ folderPath, skipUploaded: $('chk-skip').checked }),
    });
    state.scanResult = data;
    renderScanResult();
    setNotice('success', `Đã quét thấy ${data.totalFiles.toLocaleString('vi-VN')} ảnh (${data.uploadedCount.toLocaleString('vi-VN')} đã tải, ${data.pendingCount.toLocaleString('vi-VN')} ảnh còn lại).`);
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
      $('connection-pill').classList.remove('conn-offline');
      $('connection-text').textContent = 'Đã kết nối cục bộ';
      renderJob();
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

  $('site-select').addEventListener('change', (e) => {
    state.selectedSiteId = e.target.value;
    $('site-url-preview').textContent = getActiveSite().url;
    persistSettings();
  });

  $('folder-input').addEventListener('input', () => {
    persistSettings();
    renderJob();
  });
  $('batch-size').addEventListener('change', persistSettings);
  $('chk-skip').addEventListener('change', persistSettings);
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

  $('btn-export-csv').addEventListener('click', () => window.open('/api/haravan/upload/export?format=csv', '_blank', 'noopener'));
  $('btn-export-json').addEventListener('click', () => window.open('/api/haravan/upload/export?format=json', '_blank', 'noopener'));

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
    const body = {
      name: $('site-name-input').value,
      url: $('site-url-input').value,
      isDefault: $('site-default-input').checked,
    };
    try {
      const data = state.editingSiteId
        ? await apiRequest(`/api/haravan/sites/${encodeURIComponent(state.editingSiteId)}`, { method: 'PUT', body: JSON.stringify(body) })
        : await apiRequest('/api/haravan/sites', { method: 'POST', body: JSON.stringify(body) });
      state.sites = data.sites;
      if (data.site?.id) state.selectedSiteId = data.site.id;
      persistSettings();
      renderSites();
      resetSiteForm();
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    }
  });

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
      closeModal();
      return;
    }

    if (action === 'edit') {
      state.editingSiteId = id;
      $('site-name-input').value = site.name;
      $('site-url-input').value = site.url;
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
        renderSites();
      } else if (action === 'delete') {
        const data = await apiRequest(`/api/haravan/sites/${encodeURIComponent(id)}`, { method: 'DELETE' });
        state.sites = data.sites;
        if (state.editingSiteId === id) resetSiteForm();
        renderSites();
      }
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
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
  renderJob();
  connectStream();
}

init();
