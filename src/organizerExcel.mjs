import ExcelJS from 'exceljs';

const SHEET_NAME = 'Danh_sach_folder';
const GUIDE_SHEET_NAME = 'Huong_dan';

function normalizeHeader(value) {
  return String(value ?? '')
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

function extractCellString(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' || typeof value === 'boolean') return String(value).trim();
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'object') {
    if ('result' in value && value.result !== undefined && value.result !== null) {
      return extractCellString(value.result);
    }
    if (Array.isArray(value.richText)) {
      return value.richText.map((part) => part?.text || '').join('').trim();
    }
    if (typeof value.text === 'string') {
      return value.text.trim();
    }
    if (typeof value.hyperlink === 'string') {
      return String(value.text || value.hyperlink).trim();
    }
  }
  return String(value).trim();
}

function parseSkipFlag(raw) {
  const normalized = String(raw ?? '').trim().toLowerCase();
  return ['x', '1', 'true', 'yes', 'y', 'bo qua', 'bỏ qua', 'skip', 'co', 'có'].includes(normalized);
}

export async function exportFoldersToExcelBuffer({ sourceDir = '', sourceName = '', plan }) {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'Haravan Image Uploader';
  workbook.created = new Date();

  const sheet = workbook.addWorksheet(SHEET_NAME, {
    views: [{ state: 'frozen', ySplit: 1 }],
  });

  const groupByFolderId = new Map();
  for (const group of plan.groups || []) {
    const label = group.groupName || '(Lưu trực tiếp)';
    for (const folder of group.folders || []) {
      groupByFolderId.set(folder.folderId, label);
    }
  }

  const items = plan.allItems || [];
  const maxSourceLen = Math.max(20, ...items.map((f) => String(f.sourceName || '').length));
  const maxNewLen = Math.max(24, ...items.map((f) => String(f.newName || f.sourceName || '').length));

  sheet.columns = [
    { header: 'folder_id', key: 'folderId', width: 18 },
    { header: 'stt', key: 'stt', width: 8 },
    { header: 'ten_folder_goc', key: 'sourceName', width: Math.min(55, maxSourceLen + 4) },
    { header: 'so_anh', key: 'imageCount', width: 11 },
    { header: 'ten_folder_moi', key: 'newName', width: Math.min(55, maxNewLen + 6) },
    { header: 'bo_qua', key: 'skip', width: 12 },
    { header: 'nhom_du_kien', key: 'groupName', width: 18 },
  ];

  const headerRow = sheet.getRow(1);
  headerRow.height = 26;
  headerRow.eachCell((cell, colNumber) => {
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' }, name: 'Segoe UI', size: 11 };
    cell.fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: colNumber === 5 ? 'FF1D4ED8' : 'FF1E293B' },
    };
    cell.alignment = { vertical: 'middle', horizontal: colNumber === 2 || colNumber === 4 || colNumber === 6 ? 'center' : 'left' };
    cell.border = {
      bottom: { style: 'thin', color: { argb: 'FFCBD5E1' } },
    };
  });

  items.forEach((folder, idx) => {
    const row = sheet.addRow({
      folderId: folder.folderId,
      stt: folder.originalIndex || idx + 1,
      sourceName: folder.sourceName,
      imageCount: folder.imageCount,
      newName: folder.newName || folder.sourceName,
      skip: folder.skip ? 'x' : '',
      groupName: folder.skip ? '(Bỏ qua)' : (groupByFolderId.get(folder.folderId) || ''),
    });

    row.height = 22;
    row.getCell(1).font = { name: 'Consolas', size: 10, color: { argb: 'FF475569' } };
    row.getCell(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF1F5F9' } };
    row.getCell(2).alignment = { horizontal: 'center', vertical: 'middle' };
    row.getCell(3).font = { name: 'Segoe UI', size: 10, color: { argb: 'FF334155' } };
    row.getCell(4).alignment = { horizontal: 'center', vertical: 'middle' };

    // Highlight editable column E (ten_folder_moi)
    row.getCell(5).font = { name: 'Segoe UI', size: 10, bold: true, color: { argb: 'FF0F172A' } };
    row.getCell(5).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFEF9C3' } };
    row.getCell(6).alignment = { horizontal: 'center', vertical: 'middle' };
    row.getCell(7).font = { name: 'Segoe UI', size: 10, color: { argb: 'FF64748B' } };

    row.eachCell((cell) => {
      cell.border = {
        top: { style: 'hair', color: { argb: 'FFE2E8F0' } },
        bottom: { style: 'hair', color: { argb: 'FFE2E8F0' } },
        left: { style: 'hair', color: { argb: 'FFE2E8F0' } },
        right: { style: 'hair', color: { argb: 'FFE2E8F0' } },
      };
    });
  });

  sheet.autoFilter = {
    from: { row: 1, column: 1 },
    to: { row: Math.max(1, items.length + 1), column: 7 },
  };

  // Second sheet: user guide
  const guide = workbook.addWorksheet(GUIDE_SHEET_NAME);
  guide.columns = [
    { header: 'Mục', key: 'key', width: 24 },
    { header: 'Hướng dẫn sử dụng', key: 'desc', width: 80 },
  ];
  const guideHeader = guide.getRow(1);
  guideHeader.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  guideHeader.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F172A' } };

  const notes = [
    ['Thư mục cha đã quét', sourceDir || sourceName || ''],
    ['Tổng folder hợp lệ', String(items.length)],
    ['Cột folder_id (A)', 'KHÔNG SỬA cột này. Đây là ID duy nhất giúp tool cập nhật chính xác từng folder ngay cả khi bạn sắp xếp hoặc đổi thứ tự dòng.'],
    ['Cột ten_folder_moi (E)', 'Nhập tên folder mới tại đây (hỗ trợ công thức Excel như =CONCAT, =VLOOKUP...). Nếu để trống, tool sẽ giữ nguyên tên gốc.'],
    ['Cột bo_qua (F)', 'Nhập "x" hoặc "1" nếu muốn bỏ qua folder đó khi xuất ảnh. Để trống để xử lý bình thường.'],
    ['Lưu ý ký tự Windows', 'Tránh các ký tự: \\ / : * ? " < > | trong tên folder. Tool sẽ tự kiểm tra và cảnh báo trùng tên khi bạn nhập file lại.'],
  ];
  for (const [key, desc] of notes) {
    const r = guide.addRow({ key, desc });
    r.getCell(1).font = { bold: true };
  }

  const arrayBuffer = await workbook.xlsx.writeBuffer();
  const safeBase = (sourceName || 'folders').replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 40) || 'folders';
  return {
    buffer: Buffer.from(arrayBuffer),
    fileName: `doi-ten-folder-${safeBase}.xlsx`,
    contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  };
}

function parseCsvLines(text) {
  const cleanText = text.replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < cleanText.length; i += 1) {
    const ch = cleanText[i];
    if (inQuotes) {
      if (ch === '"' && cleanText[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && cleanText[i + 1] === '\n') i += 1;
      row.push(field);
      if (row.some((cell) => cell.trim() !== '')) {
        rows.push(row);
      }
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  row.push(field);
  if (row.some((cell) => cell.trim() !== '')) {
    rows.push(row);
  }
  return rows;
}

function mapColumnsFromHeaderRow(headerCells) {
  const map = {
    folderId: -1,
    sourceName: -1,
    newName: -1,
    skip: -1,
  };

  headerCells.forEach((rawHeader, index) => {
    const key = normalizeHeader(rawHeader);
    if (!key) return;
    if (['folder_id', 'id', 'ma_folder', 'folderid'].includes(key)) {
      map.folderId = index;
    } else if (['ten_folder_moi', 'new_name', 'ten_moi', 'folder_moi', 'newname', 'target_name'].includes(key)) {
      map.newName = index;
    } else if (['ten_folder_goc', 'source_name', 'ten_goc', 'old_name', 'folder_goc'].includes(key)) {
      map.sourceName = index;
    } else if (['bo_qua', 'skip', 'ignore', 'boqua'].includes(key)) {
      map.skip = index;
    }
  });

  return map;
}

export async function parseRenameExcelBuffer(buffer, fileName = '') {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new Error('File tải lên rỗng hoặc không hợp lệ.');
  }

  const lowerName = String(fileName || '').toLowerCase();
  const isCsv = lowerName.endsWith('.csv');

  if (isCsv) {
    const matrix = parseCsvLines(buffer.toString('utf8'));
    if (matrix.length < 2) {
      throw new Error('File CSV không có dữ liệu.');
    }
    const colMap = mapColumnsFromHeaderRow(matrix[0]);
    if (colMap.folderId === -1) {
      throw new Error('Không tìm thấy cột "folder_id" trong file CSV. Hãy dùng đúng file đã xuất từ công cụ.');
    }
    const rows = [];
    for (let i = 1; i < matrix.length; i += 1) {
      const cells = matrix[i];
      const folderId = String(cells[colMap.folderId] ?? '').trim();
      if (!folderId) continue;
      rows.push({
        rowNumber: i + 1,
        folderId,
        sourceName: colMap.sourceName >= 0 ? String(cells[colMap.sourceName] ?? '').trim() : '',
        newName: colMap.newName >= 0 ? String(cells[colMap.newName] ?? '').trim() : '',
        skip: colMap.skip >= 0 ? parseSkipFlag(cells[colMap.skip]) : false,
      });
    }
    return { rows, totalRows: rows.length, sheetName: 'CSV' };
  }

  const workbook = new ExcelJS.Workbook();
  try {
    await workbook.xlsx.load(buffer);
  } catch {
    throw new Error('Không đọc được file Excel (.xlsx). Vui lòng kiểm tra file không bị khóa mật khẩu hoặc hỏng định dạng.');
  }

  const sheet = workbook.getWorksheet(SHEET_NAME) || workbook.worksheets[0];
  if (!sheet || sheet.rowCount < 2) {
    throw new Error('File Excel không có sheet hoặc không có dòng dữ liệu.');
  }

  // Locate header row within first 5 rows
  let headerRowIndex = -1;
  let colMap = null;
  const maxHeaderScan = Math.min(5, sheet.rowCount);
  for (let r = 1; r <= maxHeaderScan; r += 1) {
    const row = sheet.getRow(r);
    const values = [];
    for (let c = 1; c <= Math.max(10, row.cellCount); c += 1) {
      values.push(extractCellString(row.getCell(c).value));
    }
    const candidateMap = mapColumnsFromHeaderRow(values);
    if (candidateMap.folderId !== -1) {
      headerRowIndex = r;
      colMap = candidateMap;
      break;
    }
  }

  if (headerRowIndex === -1 || !colMap) {
    throw new Error('Không tìm thấy cột "folder_id" trong file Excel. Vui lòng giữ nguyên dòng tiêu đề từ file đã xuất.');
  }

  const rows = [];
  for (let r = headerRowIndex + 1; r <= sheet.rowCount; r += 1) {
    const row = sheet.getRow(r);
    const folderId = extractCellString(row.getCell(colMap.folderId + 1).value);
    if (!folderId) continue;
    rows.push({
      rowNumber: r,
      folderId,
      sourceName: colMap.sourceName >= 0 ? extractCellString(row.getCell(colMap.sourceName + 1).value) : '',
      newName: colMap.newName >= 0 ? extractCellString(row.getCell(colMap.newName + 1).value) : '',
      skip: colMap.skip >= 0 ? parseSkipFlag(extractCellString(row.getCell(colMap.skip + 1).value)) : false,
    });
  }

  return {
    rows,
    totalRows: rows.length,
    sheetName: sheet.name,
  };
}
