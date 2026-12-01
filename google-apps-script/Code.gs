/**
 * Haravan Image Uploader - Google Apps Script Web App (2-Way Sync)
 *
 * HƯỚNG DẪN CÀI ĐẶT NHANH (3 PHÚT):
 * 1. Mở Google Sheet bạn muốn dùng để lưu log & lịch sử upload.
 * 2. Vào menu: Tiện ích mở rộng (Extensions) -> Apps Script.
 * 3. Xóa code mẫu, dán toàn bộ file này vào và nhấn Lưu (Ctrl + S).
 * 4. (Tùy chọn) Đặt SECRET_TOKEN bên dưới để bảo mật, rồi nhập giống hệt vào tool.
 * 5. Bấm Triển khai (Deploy) -> Tùy chọn triển khai mới (New deployment):
 *    - Loại (Type): Ứng dụng web (Web app)
 *    - Thực thi với tư cách (Execute as): Tôi (Me)
 *    - Người có quyền truy cập (Who has access): Bất kỳ ai (Anyone)
 * 6. Cấp quyền khi Google hỏi, sau đó copy "URL ứng dụng web" (dạng https://script.google.com/macros/s/.../exec)
 *    và dán vào mục "Google Sheets" trên Haravan Image Uploader.
 */

var SECRET_TOKEN = ''; // Tùy chọn: đặt chuỗi bí mật ví dụ 'haravan-2026', để trống nếu không cần

var INDEX_SHEET_NAME = 'Danh_Sach_Shop';
var RUN_LOG_SHEET_NAME = 'Lich_Su_Chay';

var SHOP_HEADERS = [
  'Thư mục / Sản phẩm',
  'Tên file',
  'CDN URL',
  'Haravan ID',
  'Trạng thái',
  'Thời gian',
  'Ghi chú',
  'Shop Origin',
  'Mã CDN',
  'Máy chạy'
];

var INDEX_HEADERS = [
  'Shop Origin',
  'Mã CDN',
  'Tên cửa hàng',
  'Tên Tab',
  'Cập nhật lần cuối'
];

var RUN_LOG_HEADERS = [
  'Bắt đầu',
  'Kết thúc',
  'Cửa hàng',
  'Shop Origin',
  'Mã CDN',
  'Trạng thái',
  'Tổng ảnh',
  'Thành công',
  'Xác minh server',
  'Tự thử lại OK',
  'Thất bại',
  'Bỏ qua',
  'Máy chạy',
  'Thư mục'
];

function jsonOut(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function checkAuth(token) {
  if (!SECRET_TOKEN) return true;
  return String(token || '') === String(SECRET_TOKEN);
}

function sanitizeSheetName(raw) {
  var name = String(raw || 'Haravan_Shop')
    .replace(/[\\\/\?\*\[\]:]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!name) name = 'Haravan_Shop';
  if (name.length > 85) name = name.slice(0, 85).trim();
  if (name === INDEX_SHEET_NAME || name === RUN_LOG_SHEET_NAME) {
    name = 'Shop_' + name;
  }
  return name;
}

function ensureSheetWithHeaders(ss, sheetName, headers) {
  var sheet = ss.getSheetByName(sheetName);
  if (!sheet) {
    sheet = ss.insertSheet(sheetName);
  }
  if (sheet.getLastRow() === 0) {
    sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
    sheet.setFrozenRows(1);
    try {
      sheet.getRange(1, 1, 1, headers.length).setFontWeight('bold');
    } catch (e) {}
  }
  return sheet;
}

function getSheetVersion(sheetName) {
  try {
    var props = PropertiesService.getDocumentProperties();
    return String(props.getProperty('ver_' + sheetName) || '1');
  } catch (e) {
    return '1';
  }
}

function bumpSheetVersion(sheetName) {
  var nextVer = String(new Date().getTime());
  try {
    var props = PropertiesService.getDocumentProperties();
    props.setProperty('ver_' + sheetName, nextVer);
  } catch (e) {}
  return nextVer;
}

function resolveShopTab(ss, shopOrigin, cdnShopId, shopName, createIfMissing) {
  var indexSheet = createIfMissing
    ? ensureSheetWithHeaders(ss, INDEX_SHEET_NAME, INDEX_HEADERS)
    : ss.getSheetByName(INDEX_SHEET_NAME);
  if (!indexSheet) {
    return { sheet: null, sheetName: null, shopOrigin: '', cdnShopId: '' };
  }

  var lastRow = indexSheet.getLastRow();
  var normOrigin = String(shopOrigin || '').trim().toLowerCase();
  var normCdn = String(cdnShopId || '').trim();
  var existingTabName = null;
  var existingRowIdx = -1;
  var matchedOrigin = normOrigin;
  var matchedCdn = normCdn;

  if (lastRow > 1) {
    var rows = indexSheet.getRange(2, 1, lastRow - 1, INDEX_HEADERS.length).getValues();
    for (var i = 0; i < rows.length; i++) {
      var rOrigin = String(rows[i][0] || '').trim().toLowerCase();
      var rCdn = String(rows[i][1] || '').trim();
      var rTab = String(rows[i][3] || '').trim();
      if ((normOrigin && rOrigin === normOrigin) || (normCdn && rCdn === normCdn)) {
        existingTabName = rTab;
        existingRowIdx = i + 2;
        matchedOrigin = rOrigin || normOrigin;
        matchedCdn = rCdn || normCdn;
        break;
      }
    }
  }

  var nowIso = new Date().toISOString();

  if (existingTabName) {
    // Only update Danh_Sach_Shop timestamp on write operations (avoid extra read+write on pull)
    if (createIfMissing && existingRowIdx > 1) {
      var currentVals = indexSheet.getRange(existingRowIdx, 1, 1, INDEX_HEADERS.length).getValues()[0];
      var nextOrigin = normOrigin || currentVals[0];
      var nextCdn = normCdn || currentVals[1];
      var nextName = shopName || currentVals[2];
      indexSheet.getRange(existingRowIdx, 1, 1, INDEX_HEADERS.length).setValues([[
        nextOrigin, nextCdn, nextName, existingTabName, nowIso
      ]]);
    }
    var sheet = ss.getSheetByName(existingTabName);
    if (!sheet && createIfMissing) {
      sheet = ensureSheetWithHeaders(ss, existingTabName, SHOP_HEADERS);
    }
    return { sheet: sheet, sheetName: existingTabName, shopOrigin: matchedOrigin, cdnShopId: matchedCdn };
  }

  if (!createIfMissing) {
    return { sheet: null, sheetName: null, shopOrigin: normOrigin, cdnShopId: normCdn };
  }

  var baseLabel = shopName || normOrigin.replace(/^https?:\/\//i, '') || ('CDN_' + normCdn);
  var candidate = sanitizeSheetName(baseLabel);
  var suffix = 2;
  while (ss.getSheetByName(candidate)) {
    candidate = sanitizeSheetName(baseLabel + ' (' + suffix + ')');
    suffix++;
  }

  var newSheet = ensureSheetWithHeaders(ss, candidate, SHOP_HEADERS);
  indexSheet.appendRow([normOrigin, normCdn, shopName || candidate, candidate, nowIso]);
  return { sheet: newSheet, sheetName: candidate, shopOrigin: normOrigin, cdnShopId: normCdn };
}

function handlePing(ss) {
  var sheets = ss.getSheets().map(function (s) { return s.getName(); });
  return {
    ok: true,
    spreadsheetName: ss.getName(),
    spreadsheetUrl: ss.getUrl(),
    sheets: sheets,
    serverTime: new Date().toISOString()
  };
}

function handlePushBatch(ss, payload) {
  var shopOrigin = String(payload.shopOrigin || '').trim().toLowerCase();
  var cdnShopId = String(payload.cdnShopId || '').trim();
  var shopName = String(payload.shopName || '').trim();
  var machine = String(payload.machineName || '').trim();
  var incomingRows = Array.isArray(payload.rows) ? payload.rows : [];

  if (!shopOrigin && !cdnShopId) {
    return { ok: false, error: 'Thiếu shopOrigin hoặc cdnShopId.' };
  }
  if (!incomingRows.length) {
    return { ok: true, inserted: 0, updated: 0, sheetName: null };
  }

  var resolved = resolveShopTab(ss, shopOrigin, cdnShopId, shopName, true);
  var sheet = resolved.sheet;
  var lastRow = sheet.getLastRow();

  // Build lookup map of existing fileName -> { rowNumber, hasUrl }
  var existingMap = {};
  if (lastRow > 1) {
    var existingData = sheet.getRange(2, 2, lastRow - 1, 2).getValues();
    for (var i = 0; i < existingData.length; i++) {
      var fname = String(existingData[i][0] || '').trim().toLowerCase();
      if (fname) {
        existingMap[fname] = {
          rowNumber: i + 2,
          hasUrl: Boolean(String(existingData[i][1] || '').trim())
        };
      }
    }
  }

  var toAppend = [];
  var inserted = 0;
  var updated = 0;
  var seenInBatch = {};

  for (var j = 0; j < incomingRows.length; j++) {
    var item = incomingRows[j] || {};
    var fileName = String(item.fileName || '').trim();
    if (!fileName) continue;
    var key = fileName.toLowerCase();
    var rowUrl = String(item.url || '').trim();
    var rowValues = [
      String(item.relativePath || fileName),
      fileName,
      rowUrl,
      item.id !== undefined && item.id !== null ? String(item.id) : '',
      String(item.status || (rowUrl ? 'Thành công' : 'Thất bại')),
      String(item.uploadedAt || new Date().toISOString()),
      String(item.note || ''),
      shopOrigin,
      String(item.cdnShopId || cdnShopId || ''),
      String(item.machine || machine || '')
    ];

    if (existingMap[key]) {
      // Do not overwrite an already-successful row with a failed row
      if (!rowUrl && existingMap[key].hasUrl) {
        continue;
      }
      sheet.getRange(existingMap[key].rowNumber, 1, 1, SHOP_HEADERS.length).setValues([rowValues]);
      if (rowUrl) existingMap[key].hasUrl = true;
      updated++;
    } else if (seenInBatch[key] !== undefined) {
      var idx = seenInBatch[key];
      if (rowUrl || !toAppend[idx][2]) {
        toAppend[idx] = rowValues;
      }
    } else {
      seenInBatch[key] = toAppend.length;
      toAppend.push(rowValues);
      inserted++;
    }
  }

  if (toAppend.length > 0) {
    var startRow = sheet.getLastRow() + 1;
    sheet.getRange(startRow, 1, toAppend.length, SHOP_HEADERS.length).setValues(toAppend);
  }

  // Only bump version when existing rows were modified in-place;
  // pure appends keep the same version so clients can incrementally pull only new tail rows.
  if (updated > 0) {
    bumpSheetVersion(resolved.sheetName);
  }

  return {
    ok: true,
    sheetName: resolved.sheetName,
    inserted: inserted,
    updated: updated,
    totalRows: Math.max(0, sheet.getLastRow() - 1)
  };
}

function handlePushRunSummary(ss, payload) {
  var sheet = ensureSheetWithHeaders(ss, RUN_LOG_SHEET_NAME, RUN_LOG_HEADERS);
  sheet.appendRow([
    String(payload.startedAt || ''),
    String(payload.finishedAt || new Date().toISOString()),
    String(payload.shopName || ''),
    String(payload.shopOrigin || ''),
    String(payload.cdnShopId || ''),
    String(payload.status || ''),
    Number(payload.total || 0),
    Number(payload.uploadedCount || 0),
    Number(payload.verifiedCount || 0),
    Number(payload.retriedSuccessCount || 0),
    Number(payload.failedCount || 0),
    Number(payload.skippedCount || 0),
    String(payload.machineName || ''),
    String(payload.folderPath || '')
  ]);
  return { ok: true, sheetName: RUN_LOG_SHEET_NAME };
}

function readSuccessfulRowsFromSheet(sheet, fallbackOrigin, fallbackCdnId, options) {
  var opts = options || {};
  var out = [];
  if (!sheet) return out;
  var lastRow = opts.lastRow !== undefined ? opts.lastRow : sheet.getLastRow();
  var startRow = opts.startRow && opts.startRow >= 2 ? opts.startRow : 2;
  if (lastRow < startRow) return out;

  var compact = Boolean(opts.compact);
  // Compact grouped mode only needs columns 1..6 (relativePath, fileName, url, id, status, uploadedAt)
  var colCount = compact ? 6 : 9;
  var values = sheet.getRange(startRow, 1, lastRow - startRow + 1, colCount).getValues();

  for (var i = 0; i < values.length; i++) {
    var row = values[i];
    var fileName = String(row[1] || '').trim();
    var url = String(row[2] || '').trim();
    if (!fileName || !url) continue;
    var rowId = row[3] !== '' && row[3] !== null ? row[3] : null;
    var uploadedAt = String(row[5] || '');
    var relPath = String(row[0] || fileName);
    if (compact) {
      // Compact 5-tuple (shopOrigin & cdnShopId are provided once at the group level)
      out.push([fileName, url, rowId, uploadedAt, relPath]);
    } else {
      // Legacy 7-tuple: [fileName, url, id, uploadedAt, relativePath, shopOrigin, cdnShopId]
      out.push([
        fileName,
        url,
        rowId,
        uploadedAt,
        relPath,
        String(row[7] || fallbackOrigin || '').trim().toLowerCase(),
        String(row[8] || fallbackCdnId || '').trim()
      ]);
    }
  }
  return out;
}

function readShopGroupWithCursor(sheet, sheetName, origin, cdnId, cursors, compact) {
  if (!sheet) {
    return {
      shopOrigin: origin,
      cdnShopId: cdnId,
      sheetName: sheetName,
      lastRow: 0,
      sheetVersion: '1',
      incremental: false,
      rows: []
    };
  }

  var lastRow = sheet.getLastRow();
  var sheetVersion = getSheetVersion(sheetName);
  var cursor = (cursors && origin && cursors[origin]) ? cursors[origin] : null;
  var cursorLastRow = cursor ? Number(cursor.lastRow || 0) : 0;
  var cursorVersion = cursor ? String(cursor.sheetVersion || '') : '';

  var canIncremental = cursorLastRow > 1 && cursorLastRow <= lastRow && cursorVersion === sheetVersion;
  var rows;
  if (canIncremental) {
    if (cursorLastRow === lastRow) {
      rows = [];
    } else {
      rows = readSuccessfulRowsFromSheet(sheet, origin, cdnId, {
        startRow: cursorLastRow + 1,
        lastRow: lastRow,
        compact: compact
      });
    }
  } else {
    rows = readSuccessfulRowsFromSheet(sheet, origin, cdnId, {
      startRow: 2,
      lastRow: lastRow,
      compact: compact
    });
  }

  return {
    shopOrigin: origin,
    cdnShopId: cdnId,
    sheetName: sheetName,
    lastRow: lastRow,
    sheetVersion: sheetVersion,
    incremental: canIncremental,
    rows: rows
  };
}

function handlePull(ss, payload) {
  var scope = String(payload.scope || 'shop').toLowerCase();
  var shopOrigin = String(payload.shopOrigin || '').trim().toLowerCase();
  var cdnShopId = String(payload.cdnShopId || '').trim();
  var shopName = String(payload.shopName || '').trim();
  var useGrouped = String(payload.format || '').toLowerCase() === 'grouped';
  var cursors = (payload.cursors && typeof payload.cursors === 'object') ? payload.cursors : {};

  var targets = [];
  if (scope === 'all') {
    var indexSheet = ss.getSheetByName(INDEX_SHEET_NAME);
    if (indexSheet && indexSheet.getLastRow() > 1) {
      var idxRows = indexSheet.getRange(2, 1, indexSheet.getLastRow() - 1, INDEX_HEADERS.length).getValues();
      for (var i = 0; i < idxRows.length; i++) {
        var rOrigin = String(idxRows[i][0] || '').trim().toLowerCase();
        var rCdn = String(idxRows[i][1] || '').trim();
        var rTab = String(idxRows[i][3] || '').trim();
        if (!rTab) continue;
        targets.push({
          sheet: ss.getSheetByName(rTab),
          sheetName: rTab,
          origin: rOrigin,
          cdnId: rCdn
        });
      }
    }
  } else {
    var resolved = resolveShopTab(ss, shopOrigin, cdnShopId, shopName, false);
    if (resolved.sheet) {
      targets.push({
        sheet: resolved.sheet,
        sheetName: resolved.sheetName,
        origin: resolved.shopOrigin || shopOrigin,
        cdnId: resolved.cdnShopId || cdnShopId
      });
    }
  }

  if (useGrouped) {
    var shops = [];
    var totalCount = 0;
    for (var g = 0; g < targets.length; g++) {
      var t = targets[g];
      var group = readShopGroupWithCursor(t.sheet, t.sheetName, t.origin, t.cdnId, cursors, true);
      totalCount += group.rows.length;
      shops.push(group);
    }
    return {
      ok: true,
      scope: scope,
      format: 'grouped',
      count: totalCount,
      shops: shops,
      spreadsheetName: ss.getName(),
      spreadsheetUrl: ss.getUrl()
    };
  }

  var rows = [];
  for (var m = 0; m < targets.length; m++) {
    var lt = targets[m];
    var chunk = readSuccessfulRowsFromSheet(lt.sheet, lt.origin, lt.cdnId, { compact: false });
    for (var k = 0; k < chunk.length; k++) rows.push(chunk[k]);
  }

  return {
    ok: true,
    scope: scope,
    count: rows.length,
    rows: rows,
    spreadsheetName: ss.getName(),
    spreadsheetUrl: ss.getUrl()
  };
}

function doGet(e) {
  var params = (e && e.parameter) || {};
  if (!checkAuth(params.token)) {
    return jsonOut({ ok: false, error: 'Sai mã bảo mật (SECRET_TOKEN).' });
  }
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var action = String(params.action || 'ping');
  if (action === 'ping') {
    return jsonOut(handlePing(ss));
  }
  if (action === 'pull') {
    return jsonOut(handlePull(ss, params));
  }
  return jsonOut({ ok: false, error: 'Action không hợp lệ: ' + action });
}

function doPost(e) {
  var lock = LockService.getScriptLock();
  var locked = false;
  try {
    var raw = (e && e.postData && e.postData.contents) ? e.postData.contents : '{}';
    var payload = JSON.parse(raw);
    if (!checkAuth(payload.token)) {
      return jsonOut({ ok: false, error: 'Sai mã bảo mật (SECRET_TOKEN).' });
    }
    var action = String(payload.action || '');
    var ss = SpreadsheetApp.getActiveSpreadsheet();

    if (action === 'ping') {
      return jsonOut(handlePing(ss));
    }
    if (action === 'pull') {
      return jsonOut(handlePull(ss, payload));
    }

    locked = lock.tryLock(25000);
    if (!locked) {
      return jsonOut({ ok: false, error: 'Google Sheet đang bận ghi từ máy khác, vui lòng thử lại.' });
    }

    if (action === 'push_batch') {
      return jsonOut(handlePushBatch(ss, payload));
    }
    if (action === 'push_run_summary') {
      return jsonOut(handlePushRunSummary(ss, payload));
    }
    return jsonOut({ ok: false, error: 'Action không hợp lệ: ' + action });
  } catch (err) {
    return jsonOut({ ok: false, error: err && err.message ? err.message : String(err) });
  } finally {
    if (locked) {
      try { lock.releaseLock(); } catch (e) {}
    }
  }
}
