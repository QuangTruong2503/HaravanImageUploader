const ORG_SETTINGS_KEY = 'haravan.organizer.ui.v1';

const ORG_STATUS_LABELS = {
  idle: 'Sẵn sàng',
  running: 'Đang xử lý',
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
};

const $ = (id) => document.getElementById(id);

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

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

export function initOrganizerModule({ apiRequest, setNotice, onSendToUpload }) {
  const orgState = {
    scan: null,
    plan: null,
    importSummary: null,
    activeSubTab: 'preview',
    searchQuery: '',
    filterMode: 'all',
    job: {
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
      createdGroups: [],
      results: [],
      latestLogs: [],
    },
  };

  function loadOrgSettings() {
    try {
      return JSON.parse(localStorage.getItem(ORG_SETTINGS_KEY)) || {};
    } catch {
      return {};
    }
  }

  function persistOrgSettings() {
    try {
      localStorage.setItem(ORG_SETTINGS_KEY, JSON.stringify({
        sourceDir: $('org-source-input').value,
        outputDir: $('org-output-input').value,
        recursiveInSubfolder: $('org-chk-recursive').checked,
        includeExtraFormats: $('org-chk-extra-ext').checked,
        maxPerGroup: $('org-max-per-group').value,
        groupPrefix: $('org-group-prefix').value,
        sortBy: $('org-sort-by').value,
        mode: $('org-mode').value,
        conflictMode: $('org-conflict-mode').value,
        flattenImages: $('org-chk-flatten').checked,
        autoResolveDuplicates: $('org-chk-autoresolve').checked,
        alwaysWrapGroup: $('org-chk-always-wrap').checked,
      }));
    } catch {
      // ignore
    }
  }

  function getPlanOptions() {
    return {
      maxPerGroup: Number($('org-max-per-group').value) || 25,
      groupPrefix: $('org-group-prefix').value.trim() || 'Phan_',
      alwaysWrapGroup: $('org-chk-always-wrap').checked,
      sortBy: $('org-sort-by').value,
      autoResolveDuplicates: $('org-chk-autoresolve').checked,
    };
  }

  function switchSubTab(tab) {
    orgState.activeSubTab = tab;
    const tabs = ['preview', 'logs', 'skipped'];
    for (const t of tabs) {
      $(`org-tab-${t}`).classList.toggle('active', t === tab);
      $(`org-tab-${t}`).setAttribute('aria-selected', String(t === tab));
      $(`org-view-${t}`).classList.toggle('hidden', t !== tab);
    }
  }

  function renderImportSummary() {
    const el = $('org-import-summary');
    const summary = orgState.importSummary;
    if (!summary) {
      el.classList.add('hidden');
      return;
    }

    const warnings = [];
    if (summary.unknownIds?.length) {
      warnings.push(`⚠ ${summary.unknownIds.length} ID trong file Excel không khớp thư mục hiện tại.`);
    }
    if (summary.duplicateIdsInExcel?.length) {
      warnings.push(`⚠ ${summary.duplicateIdsInExcel.length} dòng bị lặp folder_id trong Excel (đã lấy dòng cuối).`);
    }

    el.classList.remove('hidden');
    el.classList.toggle('has-warn', warnings.length > 0);
    el.innerHTML = `
      <div><strong>Đã nhập Excel:</strong> khớp ${summary.matchedCount} folder · đổi tên <strong>${summary.renamedCount}</strong> · giữ nguyên ${summary.unchangedCount}${summary.skippedMarkedCount ? ` · đánh dấu bỏ qua ${summary.skippedMarkedCount}` : ''}.</div>
      ${warnings.length ? `<div style="margin-top:4px">${warnings.map(escapeHtml).join('<br>')}</div>` : ''}
    `;
  }

  function renderValidationAlert() {
    const alertBox = $('org-validation-alert');
    const plan = orgState.plan;
    if (!plan || plan.validation?.valid) {
      alertBox.classList.add('hidden');
      return;
    }

    const invalidCount = plan.validation.invalidItems?.length || 0;
    const dupCount = plan.validation.duplicateGroups?.length || 0;
    const parts = [];
    if (invalidCount > 0) {
      parts.push(`${invalidCount} folder có tên chứa ký tự không hợp lệ trên Windows`);
    }
    if (dupCount > 0) {
      const sample = plan.validation.duplicateGroups[0];
      parts.push(`${dupCount} nhóm bị trùng tên mới (ví dụ: "${sample.targetName}" lặp ${sample.count} lần)`);
    }

    $('org-validation-text').textContent = parts.join(' · ');
    $('org-btn-sanitize').classList.toggle('hidden', invalidCount === 0);
    $('org-btn-enable-autoresolve').classList.toggle('hidden', dupCount === 0);
    alertBox.classList.remove('hidden');
  }

  function renderSkippedTab() {
    const scan = orgState.scan;
    const emptyFolders = scan?.emptyFolders || [];
    const extEntries = Object.entries(scan?.skippedExtensions || {}).sort((a, b) => b[1] - a[1]);
    const totalBadge = emptyFolders.length;
    $('org-tab-skipped-count').textContent = String(totalBadge);

    const hasAnything = emptyFolders.length > 0 || extEntries.length > 0;
    $('org-skipped-empty').classList.toggle('hidden', hasAnything);
    $('org-skipped-content').classList.toggle('hidden', !hasAnything);
    if (!hasAnything) return;

    $('org-skipped-exts').innerHTML = extEntries.length > 0
      ? `<span class="hint" style="align-self:center">File không phải ảnh đã lọc bỏ:</span>${extEntries.map(([ext, count]) => `<span class="ext-chip">${escapeHtml(ext)}: ${count}</span>`).join('')}`
      : '';

    $('org-skipped-table').classList.toggle('hidden', emptyFolders.length === 0);
    $('org-skipped-tbody').innerHTML = emptyFolders.map((folder) => `
      <tr>
        <td><strong>${escapeHtml(folder.sourceName)}</strong></td>
        <td><span class="badge badge-warning">${escapeHtml(folder.reason)}</span></td>
      </tr>
    `).join('');
  }

  function renderPreviewGroups() {
    const plan = orgState.plan;
    const hasPlan = Boolean(plan && plan.allItems?.length > 0);
    $('org-preview-toolbar').classList.toggle('hidden', !hasPlan);
    $('org-preview-empty').classList.toggle('hidden', hasPlan);
    $('org-groups-list').classList.toggle('hidden', !hasPlan);

    if (!hasPlan) {
      $('org-tab-preview-count').textContent = '0';
      return;
    }

    $('org-tab-preview-count').textContent = String(plan.totalActiveFolders);

    const query = orgState.searchQuery.trim().toLowerCase();
    const filter = orgState.filterMode;

    const matchesFilter = (item) => {
      if (query) {
        const hay = `${item.folderId} ${item.sourceName} ${item.newName} ${item.effectiveName}`.toLowerCase();
        if (!hay.includes(query)) return false;
      }
      if (filter === 'renamed') return !item.skip && item.effectiveName !== item.sourceName;
      if (filter === 'issues') return !item.skip && (!item.isValidName || item.hasDuplicate);
      if (filter === 'skipped') return Boolean(item.skip);
      return true;
    };

    const createdGroupPathByName = new Map();
    for (const cg of orgState.job.createdGroups || []) {
      createdGroupPathByName.set(cg.groupName, cg.groupPath);
    }

    const isRunning = ['running', 'stopping'].includes(orgState.job.status);

    const renderFolderRows = (folders) => folders.map((item) => {
      const hasIssue = !item.skip && (!item.isValidName || item.hasDuplicate);
      const isRenamed = !item.skip && (item.effectiveName !== item.sourceName);
      const inputClass = [
        'inline-name-input',
        hasIssue ? 'is-invalid' : (isRenamed ? 'is-renamed' : ''),
      ].filter(Boolean).join(' ');

      let hintHtml = '';
      if (!item.skip && !item.isValidName) {
        hintHtml = `<span class="inline-hint err">⚠ ${escapeHtml(item.nameError)}</span>`;
      } else if (!item.skip && item.hasDuplicate) {
        hintHtml = '<span class="inline-hint err">⚠ Trùng tên folder mới</span>';
      } else if (!item.skip && item.wasAutoRenamed) {
        hintHtml = `<span class="inline-hint ok">→ Xuất thành: <strong>${escapeHtml(item.effectiveName)}</strong></span>`;
      } else if (isRenamed) {
        hintHtml = '<span class="inline-hint ok">✓ Đã đổi tên</span>';
      }

      return `
        <tr class="${item.skip ? 'row-skipped' : ''}">
          <td style="width:36px">
            <input type="checkbox" class="org-folder-chk" data-folder-id="${escapeHtml(item.folderId)}" ${item.skip ? '' : 'checked'} ${isRunning ? 'disabled' : ''} aria-label="Chọn ${escapeHtml(item.sourceName)}" />
          </td>
          <td style="width:125px">
            <span class="id-chip" title="ID duy nhất dùng để khớp khi nhập Excel">${escapeHtml(item.folderId)}</span>
          </td>
          <td>
            <strong>${escapeHtml(item.sourceName)}</strong>
            <small>${item.imageCount} ảnh · ${formatBytes(item.totalBytes)}${item.nonImageCount ? ` · lọc bỏ ${item.nonImageCount} file rác` : ''}</small>
          </td>
          <td>
            <div class="inline-name-wrap">
              <input type="text" class="${inputClass}" data-rename-id="${escapeHtml(item.folderId)}" value="${escapeHtml(item.newName)}" ${isRunning || item.skip ? 'disabled' : ''} />
              ${hintHtml}
            </div>
          </td>
        </tr>
      `;
    }).join('');

    const htmlParts = [];

    if (filter === 'skipped') {
      const skippedItems = plan.allItems.filter(matchesFilter);
      if (skippedItems.length === 0) {
        htmlParts.push('<div class="empty-state"><h3>Không có thư mục nào đang bị bỏ chọn</h3><p>Bỏ tick hoặc đánh dấu "x" ở cột bo_qua trong Excel để loại trừ thư mục.</p></div>');
      } else {
        htmlParts.push(`
          <details class="group-card" open>
            <summary class="group-card-head">
              <div class="group-title-left">
                <span class="group-chevron">▶</span>
                <span class="badge badge-warning">Bỏ chọn (${skippedItems.length})</span>
                <span class="group-meta">Các thư mục này sẽ không được copy/move</span>
              </div>
            </summary>
            <div class="group-card-body">
              <table class="data-table org-folder-table">
                <thead><tr><th></th><th>Folder ID</th><th>Tên gốc</th><th>Tên folder mới</th></tr></thead>
                <tbody>${renderFolderRows(skippedItems)}</tbody>
              </table>
            </div>
          </details>
        `);
      }
    } else {
      for (const group of plan.groups || []) {
        const filteredFolders = group.folders.filter(matchesFilter);
        if (filteredFolders.length === 0) continue;

        const createdPath = group.groupName
          ? createdGroupPathByName.get(group.groupName)
          : (orgState.job.status === 'completed' ? orgState.job.outputDir : null);

        const uploadBtnHtml = createdPath
          ? `<button type="button" class="btn btn-sm org-send-group-btn" data-upload-path="${escapeHtml(createdPath)}">⬆ Upload nhóm này</button>`
          : '';

        htmlParts.push(`
          <details class="group-card" ${plan.groups.length <= 6 || query || filter !== 'all' ? 'open' : ''}>
            <summary class="group-card-head">
              <div class="group-title-left">
                <span class="group-chevron">▶</span>
                <span class="group-name-pill">${escapeHtml(group.groupName || 'Lưu trực tiếp')}</span>
                <span class="group-meta">${group.folderCount} folder · ${group.imageCount.toLocaleString('vi-VN')} ảnh · ${formatBytes(group.totalBytes)}</span>
              </div>
              <div class="head-actions">${uploadBtnHtml}</div>
            </summary>
            <div class="group-card-body">
              <table class="data-table org-folder-table">
                <thead>
                  <tr>
                    <th></th>
                    <th>Folder ID</th>
                    <th>Thư mục gốc</th>
                    <th>Tên folder mới (sửa trực tiếp hoặc qua Excel)</th>
                  </tr>
                </thead>
                <tbody>${renderFolderRows(filteredFolders)}</tbody>
              </table>
            </div>
          </details>
        `);
      }

      // Also show skipped folders collapsed at bottom when filter === 'all'
      if (filter === 'all') {
        const skippedItems = plan.allItems.filter((item) => item.skip && matchesFilter(item));
        if (skippedItems.length > 0) {
          htmlParts.push(`
            <details class="group-card">
              <summary class="group-card-head">
                <div class="group-title-left">
                  <span class="group-chevron">▶</span>
                  <span class="badge">Đã bỏ chọn (${skippedItems.length})</span>
                  <span class="group-meta">Tick lại để đưa vào danh sách xử lý</span>
                </div>
              </summary>
              <div class="group-card-body">
                <table class="data-table org-folder-table">
                  <thead><tr><th></th><th>Folder ID</th><th>Thư mục gốc</th><th>Tên folder mới</th></tr></thead>
                  <tbody>${renderFolderRows(skippedItems)}</tbody>
                </table>
              </div>
            </details>
          `);
        }
      }

      if (htmlParts.length === 0) {
        htmlParts.push('<div class="empty-state"><h3>Không tìm thấy thư mục phù hợp bộ lọc</h3><p>Thử xóa từ khóa tìm kiếm hoặc chuyển về bộ lọc "Tất cả".</p></div>');
      }
    }

    $('org-groups-list').innerHTML = htmlParts.join('');
  }

  function renderJobAndControls() {
    const job = orgState.job;
    const scan = orgState.scan;
    const plan = orgState.plan;
    const isRunning = ['running', 'stopping'].includes(job.status);

    // Controls disabled states
    $('org-source-input').disabled = isRunning;
    $('org-btn-pick-source').disabled = isRunning;
    $('org-chk-recursive').disabled = isRunning;
    $('org-chk-extra-ext').disabled = isRunning;
    $('org-btn-scan').disabled = isRunning || !$('org-source-input').value.trim();

    const hasScan = Boolean(scan && plan && plan.allItems?.length > 0);
    $('org-btn-export-excel').disabled = isRunning || !hasScan;
    $('org-btn-import-excel').disabled = isRunning || !hasScan;
    $('org-btn-reset-names').classList.toggle('hidden', !hasScan || (plan.renamedCount === 0 && plan.totalSkippedFolders === 0));
    $('org-btn-reset-names').disabled = isRunning;

    $('org-output-input').disabled = isRunning;
    $('org-btn-pick-output').disabled = isRunning;
    $('org-btn-suggest-output').disabled = isRunning || !scan?.suggestedOutputDir;

    $('org-max-per-group').disabled = isRunning;
    $('org-group-prefix').disabled = isRunning;
    $('org-sort-by').disabled = isRunning;
    $('org-mode').disabled = isRunning;
    $('org-conflict-mode').disabled = isRunning;
    $('org-chk-flatten').disabled = isRunning;
    $('org-chk-autoresolve').disabled = isRunning;
    $('org-chk-always-wrap').disabled = isRunning;

    const canStart = hasScan
      && plan.totalActiveFolders > 0
      && plan.validation?.valid
      && Boolean($('org-output-input').value.trim());

    $('org-btn-start').classList.toggle('hidden', isRunning);
    $('org-btn-start').disabled = !canStart;
    $('org-btn-stop').classList.toggle('hidden', !isRunning);
    $('org-btn-stop').disabled = job.status === 'stopping';
    $('org-btn-stop').textContent = job.status === 'stopping' ? 'Đang dừng an toàn…' : '■ Dừng an toàn';

    const completedOutput = job.outputDir && ['completed', 'stopped'].includes(job.status);
    $('org-btn-open-output').disabled = !completedOutput;
    $('org-btn-send-upload').disabled = !completedOutput;
    $('org-btn-export-report').disabled = !(job.results?.length > 0);

    // Status badge
    const badge = $('org-status-badge');
    badge.textContent = ORG_STATUS_LABELS[job.status] || job.status;
    badge.className = 'badge';
    if (job.status === 'completed') badge.classList.add('badge-success');
    else if (job.status === 'error') badge.classList.add('badge-error');
    else if (job.status === 'stopping' || job.status === 'stopped') badge.classList.add('badge-warning');

    // Workspace tab count badge
    const wsBadge = $('ws-org-badge');
    if (plan?.totalActiveFolders > 0) {
      wsBadge.textContent = String(plan.totalActiveFolders);
      wsBadge.classList.remove('hidden');
    } else {
      wsBadge.classList.add('hidden');
    }

    // Metrics
    $('org-m-folders').textContent = (plan?.totalActiveFolders ?? 0).toLocaleString('vi-VN');
    $('org-m-renamed').textContent = (plan?.renamedCount ?? 0).toLocaleString('vi-VN');
    $('org-m-images').textContent = (plan?.totalImages ?? 0).toLocaleString('vi-VN');
    $('org-m-groups').textContent = (plan?.groupCount ?? 0).toLocaleString('vi-VN');
    $('org-size-estimate').textContent = `Dung lượng ước tính: ${formatBytes(plan?.totalBytes ?? 0)}`;

    // Scan summary card on left panel
    $('org-scan-summary').classList.toggle('hidden', !scan);
    if (scan) {
      $('org-sum-valid').textContent = String(plan?.allItems?.length ?? 0);
      $('org-sum-empty').textContent = String(scan.emptyFolders?.length ?? 0);
      $('org-sum-images').textContent = (scan.totalImages ?? 0).toLocaleString('vi-VN');

      const extraNotes = [];
      if (scan.totalNonImages > 0) extraNotes.push(`Đã lọc bỏ ${scan.totalNonImages} file không phải ảnh.`);
      if (scan.rootLooseImagesCount > 0) extraNotes.push(`Có ${scan.rootLooseImagesCount} ảnh lẻ nằm ngoài thư mục con.`);
      const extraEl = $('org-sum-extra');
      extraEl.classList.toggle('hidden', extraNotes.length === 0);
      extraEl.textContent = extraNotes.join(' ');
    }

    // Progress bar
    if (isRunning) {
      $('org-progress-label').textContent = `${job.currentGroup ? `[${job.currentGroup}] ` : ''}Đang xử lý: ${job.currentFolder || '…'} (${job.processedFolders}/${job.totalFolders} folder)`;
      $('org-progress-count').textContent = `${job.processedImages.toLocaleString('vi-VN')} / ${job.totalImages.toLocaleString('vi-VN')} (${job.percent}%)`;
      $('org-progress-fill').style.width = `${job.percent}%`;
    } else if (job.status === 'completed' || job.status === 'stopped') {
      $('org-progress-label').textContent = `${job.status === 'completed' ? 'Hoàn tất' : 'Đã dừng'}: ${job.processedFolders}/${job.totalFolders} folder · ${job.copiedImages.toLocaleString('vi-VN')} ảnh thành công${job.failedImages ? ` · ${job.failedImages} lỗi` : ''}`;
      $('org-progress-count').textContent = `${job.processedImages.toLocaleString('vi-VN')} / ${job.totalImages.toLocaleString('vi-VN')} (${job.percent}%)`;
      $('org-progress-fill').style.width = `${job.percent}%`;
    } else if (plan) {
      const splitNote = plan.shouldSplit
        ? `Sẽ chia thành ${plan.groupCount} nhóm (tối đa ${plan.maxPerGroup} folder/nhóm)`
        : `Lưu thẳng ${plan.totalActiveFolders} folder vào thư mục đích (≤ ${plan.maxPerGroup} folder)`;
      $('org-progress-label').textContent = splitNote;
      $('org-progress-count').textContent = `0 / ${(plan.totalImages || 0).toLocaleString('vi-VN')} (0%)`;
      $('org-progress-fill').style.width = '0%';
    } else {
      $('org-progress-label').textContent = 'Chọn thư mục cha để quét & xem trước kế hoạch chia nhóm';
      $('org-progress-count').textContent = '0 / 0 (0%)';
      $('org-progress-fill').style.width = '0%';
    }

    // Logs table
    const logs = job.latestLogs || [];
    $('org-tab-logs-count').textContent = String(logs.length);
    $('org-logs-empty').classList.toggle('hidden', logs.length > 0);
    $('org-logs-table').classList.toggle('hidden', logs.length === 0);
    $('org-logs-tbody').innerHTML = logs.map((log) => {
      const levelClass = log.level === 'success' ? 'badge-success' : log.level === 'error' ? 'badge-error' : log.level === 'warning' ? 'badge-warning' : '';
      return `
        <tr>
          <td>
            <strong>${escapeHtml(log.folderName || 'Hệ thống')}</strong>
            <small>${escapeHtml(formatTime(log.timestamp))}${log.folderId ? ` · ${escapeHtml(log.folderId)}` : ''}${log.groupName ? ` · ${escapeHtml(log.groupName)}` : ''}</small>
          </td>
          <td><span class="badge ${levelClass}">${escapeHtml(LEVEL_LABELS[log.level] || log.level)}</span></td>
          <td>${escapeHtml(log.message)}</td>
        </tr>
      `;
    }).join('');
  }

  function renderAll() {
    renderValidationAlert();
    renderImportSummary();
    renderPreviewGroups();
    renderSkippedTab();
    renderJobAndControls();
  }

  async function scanParent(overridePath) {
    const sourceDir = typeof overridePath === 'string' ? overridePath : $('org-source-input').value;
    if (!sourceDir.trim()) return;
    $('org-btn-scan').disabled = true;
    $('org-btn-scan').textContent = 'Đang quét…';
    try {
      const data = await apiRequest('/api/organizer/scan', {
        method: 'POST',
        body: JSON.stringify({
          sourceDir,
          includeExtraFormats: $('org-chk-extra-ext').checked,
          recursiveInSubfolder: $('org-chk-recursive').checked,
          ...getPlanOptions(),
        }),
      });
      orgState.scan = data.scan;
      orgState.plan = data.plan;
      orgState.importSummary = null;

      // Auto-suggest output directory if currently empty or looks like a previous auto-suggestion
      const currentOut = $('org-output-input').value.trim();
      if (!currentOut || currentOut.endsWith('_Sorted')) {
        $('org-output-input').value = data.scan.suggestedOutputDir || '';
        persistOrgSettings();
      }

      switchSubTab('preview');
      renderAll();
      setNotice(
        'success',
        `Đã quét thấy ${data.plan.totalActiveFolders} folder có ảnh (${data.plan.totalImages.toLocaleString('vi-VN')} ảnh). Bạn có thể xuất Excel để đổi tên hoặc chạy luôn.`,
      );
    } catch (err) {
      setNotice('error', err.message);
    } finally {
      $('org-btn-scan').textContent = 'Quét thư mục cha';
      renderJobAndControls();
    }
  }

  async function recomputePlan() {
    persistOrgSettings();
    if (!orgState.scan) {
      renderJobAndControls();
      return;
    }
    try {
      const data = await apiRequest('/api/organizer/plan', {
        method: 'POST',
        body: JSON.stringify(getPlanOptions()),
      });
      orgState.scan = data.scan;
      orgState.plan = data.plan;
      renderAll();
    } catch (err) {
      setNotice('error', err.message);
    }
  }

  async function patchSingleFolder(folderId, patch) {
    try {
      const data = await apiRequest('/api/organizer/folders/update', {
        method: 'POST',
        body: JSON.stringify({
          updates: [{ folderId, ...patch }],
          options: getPlanOptions(),
        }),
      });
      orgState.scan = data.scan;
      orgState.plan = data.plan;
      renderAll();
    } catch (err) {
      setNotice('error', err.message);
    }
  }

  async function exportExcel() {
    $('org-btn-export-excel').disabled = true;
    $('org-btn-export-excel').textContent = 'Đang tạo file Excel…';
    try {
      const response = await fetch('/api/organizer/excel/export', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ options: getPlanOptions() }),
      });
      if (!response.ok) {
        const errPayload = await response.json().catch(() => ({}));
        throw new Error(errPayload.error || `HTTP ${response.status}`);
      }
      const blob = await response.blob();
      const disposition = response.headers.get('Content-Disposition') || '';
      const match = disposition.match(/filename="([^"]+)"/i);
      const fileName = match ? match[1] : 'doi-ten-folder.xlsx';

      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = fileName;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);

      setNotice('success', `Đã xuất file ${fileName}. Hãy sửa cột ten_folder_moi rồi bấm "Nhập Excel cập nhật tên".`);
    } catch (err) {
      setNotice('error', err.message);
    } finally {
      $('org-btn-export-excel').textContent = '📤 Xuất Excel danh sách folder (.xlsx)';
      renderJobAndControls();
    }
  }

  async function importExcelFile(file) {
    if (!file) return;
    $('org-btn-import-excel').disabled = true;
    $('org-btn-import-excel').textContent = 'Đang đọc & đối chiếu ID…';
    try {
      const buffer = await file.arrayBuffer();
      const contentBase64 = arrayBufferToBase64(buffer);
      const data = await apiRequest('/api/organizer/excel/import', {
        method: 'POST',
        body: JSON.stringify({
          fileName: file.name,
          contentBase64,
          options: getPlanOptions(),
        }),
      });
      orgState.scan = data.scan;
      orgState.plan = data.plan;
      orgState.importSummary = data.importSummary;
      switchSubTab('preview');
      renderAll();

      const sum = data.importSummary;
      if (sum.matchedCount === 0) {
        setNotice('error', 'Không có folder_id nào trong file Excel khớp với thư mục vừa quét. Hãy kiểm tra lại đúng file Excel.');
      } else if (!data.plan.validation.valid) {
        setNotice('info', `Đã cập nhật ${sum.renamedCount} tên mới từ Excel, nhưng có tên trùng hoặc ký tự lỗi cần xử lý.`);
      } else {
        setNotice('success', `Đã cập nhật chính xác theo folder_id: đổi tên ${sum.renamedCount} folder, giữ nguyên ${sum.unchangedCount}, bỏ qua ${sum.skippedMarkedCount}.`);
      }
    } catch (err) {
      setNotice('error', err.message);
    } finally {
      $('org-btn-import-excel').textContent = '📥 Nhập Excel cập nhật tên (.xlsx / .csv)';
      $('org-excel-file-input').value = '';
      renderJobAndControls();
    }
  }

  function connectOrganizerStream() {
    const es = new EventSource('/api/organizer/stream');
    es.onmessage = (event) => {
      try {
        const prevStatus = orgState.job.status;
        orgState.job = JSON.parse(event.data);
        renderJobAndControls();
        if (prevStatus !== orgState.job.status && ['completed', 'stopped'].includes(orgState.job.status)) {
          renderPreviewGroups();
        }
      } catch {
        // ignore
      }
    };
  }

  function bindEvents() {
    $('org-source-input').addEventListener('input', () => {
      persistOrgSettings();
      renderJobAndControls();
    });
    $('org-output-input').addEventListener('input', () => {
      persistOrgSettings();
      renderJobAndControls();
    });

    $('org-btn-pick-source').addEventListener('click', async () => {
      $('org-btn-pick-source').disabled = true;
      $('org-btn-pick-source').textContent = 'Đang mở…';
      try {
        const data = await apiRequest('/api/haravan/pick-folder', {
          method: 'POST',
          body: JSON.stringify({
            initialPath: $('org-source-input').value,
            title: 'Chọn thư mục cha chứa các thư mục con cần lọc ảnh',
          }),
        });
        if (!data.cancelled && data.folderPath) {
          $('org-source-input').value = data.folderPath;
          persistOrgSettings();
          await scanParent(data.folderPath);
        }
      } catch (err) {
        setNotice('error', err.message);
      } finally {
        $('org-btn-pick-source').textContent = 'Chọn từ máy';
        renderJobAndControls();
      }
    });

    $('org-btn-pick-output').addEventListener('click', async () => {
      $('org-btn-pick-output').disabled = true;
      $('org-btn-pick-output').textContent = 'Đang mở…';
      try {
        const data = await apiRequest('/api/haravan/pick-folder', {
          method: 'POST',
          body: JSON.stringify({
            initialPath: $('org-output-input').value || $('org-source-input').value,
            title: 'Chọn thư mục lưu kết quả ảnh đã lọc',
          }),
        });
        if (!data.cancelled && data.folderPath) {
          $('org-output-input').value = data.folderPath;
          persistOrgSettings();
          renderJobAndControls();
          setNotice('info', `Đã đặt thư mục lưu: ${data.folderPath}`);
        }
      } catch (err) {
        setNotice('error', err.message);
      } finally {
        $('org-btn-pick-output').textContent = 'Chọn nơi lưu';
        renderJobAndControls();
      }
    });

    $('org-btn-suggest-output').addEventListener('click', () => {
      if (orgState.scan?.suggestedOutputDir) {
        $('org-output-input').value = orgState.scan.suggestedOutputDir;
        persistOrgSettings();
        renderJobAndControls();
      }
    });

    $('org-btn-scan').addEventListener('click', () => scanParent());
    $('org-chk-recursive').addEventListener('change', () => {
      persistOrgSettings();
      if (orgState.scan) scanParent();
    });
    $('org-chk-extra-ext').addEventListener('change', () => {
      persistOrgSettings();
      if (orgState.scan) scanParent();
    });

    // Plan option changes -> live recompute preview
    for (const id of ['org-max-per-group', 'org-group-prefix', 'org-sort-by', 'org-chk-autoresolve', 'org-chk-always-wrap']) {
      $(id).addEventListener('change', recomputePlan);
    }
    for (const id of ['org-mode', 'org-conflict-mode', 'org-chk-flatten']) {
      $(id).addEventListener('change', persistOrgSettings);
    }

    // Excel export & import
    $('org-btn-export-excel').addEventListener('click', exportExcel);
    $('org-btn-import-excel').addEventListener('click', () => $('org-excel-file-input').click());
    $('org-excel-file-input').addEventListener('change', (e) => {
      const file = e.target.files?.[0];
      if (file) importExcelFile(file);
    });

    $('org-btn-reset-names').addEventListener('click', async () => {
      try {
        const data = await apiRequest('/api/organizer/folders/reset', {
          method: 'POST',
          body: JSON.stringify({ options: getPlanOptions() }),
        });
        orgState.scan = data.scan;
        orgState.plan = data.plan;
        orgState.importSummary = null;
        renderAll();
        setNotice('info', 'Đã khôi phục toàn bộ tên folder về tên gốc ban đầu.');
      } catch (err) {
        setNotice('error', err.message);
      }
    });

    $('org-btn-sanitize').addEventListener('click', async () => {
      try {
        const data = await apiRequest('/api/organizer/folders/sanitize', {
          method: 'POST',
          body: JSON.stringify({ options: getPlanOptions() }),
        });
        orgState.scan = data.scan;
        orgState.plan = data.plan;
        renderAll();
        setNotice('success', 'Đã tự động làm sạch các ký tự không hợp lệ trong tên folder.');
      } catch (err) {
        setNotice('error', err.message);
      }
    });

    $('org-btn-enable-autoresolve').addEventListener('click', () => {
      $('org-chk-autoresolve').checked = true;
      recomputePlan();
    });

    // Start & Stop organizer job
    $('org-btn-start').addEventListener('click', async () => {
      const mode = $('org-mode').value;
      if (mode === 'move') {
        const ok = window.confirm('Bạn đang chọn chế độ DI CHUYỂN (Move) — ảnh sẽ bị chuyển khỏi thư mục gốc. Tiếp tục?');
        if (!ok) return;
      }
      try {
        const data = await apiRequest('/api/organizer/start', {
          method: 'POST',
          body: JSON.stringify({
            outputDir: $('org-output-input').value,
            mode,
            flattenImages: $('org-chk-flatten').checked,
            conflictMode: $('org-conflict-mode').value,
            ...getPlanOptions(),
          }),
        });
        if (data.state) orgState.job = data.state;
        switchSubTab('logs');
        renderJobAndControls();
        setNotice('info', 'Đang lọc ảnh & tạo các nhóm thư mục…');
      } catch (err) {
        setNotice('error', err.message);
      }
    });

    $('org-btn-stop').addEventListener('click', async () => {
      try {
        const data = await apiRequest('/api/organizer/stop', { method: 'POST' });
        if (data.state) orgState.job = data.state;
        renderJobAndControls();
        setNotice('info', 'Đã gửi lệnh dừng an toàn.');
      } catch (err) {
        setNotice('error', err.message);
      }
    });

    // Quick post-run actions
    $('org-btn-open-output').addEventListener('click', async () => {
      const target = orgState.job.outputDir || $('org-output-input').value;
      try {
        await apiRequest('/api/organizer/open-folder', {
          method: 'POST',
          body: JSON.stringify({ folderPath: target }),
        });
      } catch (err) {
        setNotice('error', err.message);
      }
    });

    $('org-btn-send-upload').addEventListener('click', () => {
      const target = orgState.job.outputDir || $('org-output-input').value;
      if (target && typeof onSendToUpload === 'function') {
        onSendToUpload(target);
      }
    });

    $('org-btn-export-report').addEventListener('click', () => {
      window.open('/api/organizer/export?format=csv', '_blank', 'noopener');
    });

    // Sub-tabs
    $('org-tab-preview').addEventListener('click', () => switchSubTab('preview'));
    $('org-tab-logs').addEventListener('click', () => switchSubTab('logs'));
    $('org-tab-skipped').addEventListener('click', () => switchSubTab('skipped'));

    // Preview search & filter pills
    $('org-search-input').addEventListener('input', (e) => {
      orgState.searchQuery = e.target.value;
      renderPreviewGroups();
    });

    document.querySelector('.filter-pills').addEventListener('click', (e) => {
      const btn = e.target.closest('.pill-btn');
      if (!btn) return;
      orgState.filterMode = btn.dataset.filter;
      document.querySelectorAll('.filter-pills .pill-btn').forEach((el) => {
        el.classList.toggle('active', el === btn);
      });
      renderPreviewGroups();
    });

    // Delegated events inside preview groups (inline rename, skip checkbox, upload single group)
    $('org-groups-list').addEventListener('change', (e) => {
      const chk = e.target.closest('.org-folder-chk');
      if (chk) {
        patchSingleFolder(chk.dataset.folderId, { skip: !chk.checked });
        return;
      }
      const input = e.target.closest('input[data-rename-id]');
      if (input) {
        patchSingleFolder(input.dataset.renameId, { newName: input.value });
      }
    });

    $('org-groups-list').addEventListener('keydown', (e) => {
      const input = e.target.closest('input[data-rename-id]');
      if (input && e.key === 'Enter') {
        e.preventDefault();
        input.blur();
      }
    });

    $('org-groups-list').addEventListener('click', (e) => {
      const uploadBtn = e.target.closest('.org-send-group-btn');
      if (uploadBtn) {
        e.preventDefault();
        e.stopPropagation();
        const targetPath = uploadBtn.dataset.uploadPath;
        if (targetPath && typeof onSendToUpload === 'function') {
          onSendToUpload(targetPath);
        }
      }
    });
  }

  // Restore saved preferences
  const saved = loadOrgSettings();
  if (saved.sourceDir) $('org-source-input').value = saved.sourceDir;
  if (saved.outputDir) $('org-output-input').value = saved.outputDir;
  if (typeof saved.recursiveInSubfolder === 'boolean') $('org-chk-recursive').checked = saved.recursiveInSubfolder;
  if (typeof saved.includeExtraFormats === 'boolean') $('org-chk-extra-ext').checked = saved.includeExtraFormats;
  if (saved.maxPerGroup) $('org-max-per-group').value = saved.maxPerGroup;
  if (saved.groupPrefix) $('org-group-prefix').value = saved.groupPrefix;
  if (saved.sortBy) $('org-sort-by').value = saved.sortBy;
  if (saved.mode) $('org-mode').value = saved.mode;
  if (saved.conflictMode) $('org-conflict-mode').value = saved.conflictMode;
  if (typeof saved.flattenImages === 'boolean') $('org-chk-flatten').checked = saved.flattenImages;
  if (typeof saved.autoResolveDuplicates === 'boolean') $('org-chk-autoresolve').checked = saved.autoResolveDuplicates;
  if (typeof saved.alwaysWrapGroup === 'boolean') $('org-chk-always-wrap').checked = saved.alwaysWrapGroup;

  bindEvents();
  renderAll();
  connectOrganizerStream();
}
