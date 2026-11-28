import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import ExcelJS from 'exceljs';
import {
  FolderOrganizerService,
  applyExcelRenameItems,
  buildDistributionPlan,
  generateFolderId,
  isSubPath,
  sanitizeWindowsFolderName,
  scanParentFolder,
  validateFolderName,
} from '../src/folderOrganizer.mjs';
import { exportFoldersToExcelBuffer, parseRenameExcelBuffer } from '../src/organizerExcel.mjs';
import { createApiMiddleware } from '../src/apiMiddleware.mjs';

function createTempDir(prefix = 'haravan-organizer-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createSampleParentFolder(rootDir, folderCount = 5) {
  const parent = path.join(rootDir, 'Kho_Anh_Goc');
  fs.mkdirSync(parent, { recursive: true });

  for (let i = 1; i <= folderCount; i += 1) {
    const sub = path.join(parent, `San pham ${i}`);
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(sub, `anh-1.jpg`), `jpg-${i}-1`);
    fs.writeFileSync(path.join(sub, `anh-2.png`), `png-${i}-2`);
    fs.writeFileSync(path.join(sub, `video-rac.mp4`), 'not-an-image');
    fs.writeFileSync(path.join(sub, `mo-ta.txt`), 'text-file');
  }

  // Empty folder (only PDF/video -> 0 images)
  const emptyFolder = path.join(parent, 'Folder_Khong_Co_Anh');
  fs.mkdirSync(emptyFolder, { recursive: true });
  fs.writeFileSync(path.join(emptyFolder, 'catalog.pdf'), 'pdf-data');

  // Nested sub-subfolder with duplicate image name
  const nestedSub = path.join(parent, 'San pham 1', 'chi-tiet');
  fs.mkdirSync(nestedSub, { recursive: true });
  fs.writeFileSync(path.join(nestedSub, 'anh-1.jpg'), 'nested-dup-img');

  // Loose file at root
  fs.writeFileSync(path.join(parent, 'anh-le-goc.jpg'), 'loose-img');
  return parent;
}

test('generates stable unique folder_id and validates/sanitizes Windows folder names', () => {
  const id1 = generateFolderId('Bộ khoan pin 18V');
  const id2 = generateFolderId('bộ khoan pin 18v');
  assert.equal(id1, id2);
  assert.match(id1, /^FLD-[0-9A-F]{8}$/);

  const used = new Set([id1]);
  const idCollision = generateFolderId('Bộ khoan pin 18V', used);
  assert.notEqual(idCollision, id1);
  assert.equal(idCollision, `${id1}-2`);

  assert.equal(validateFolderName('Máy khoan: 18V*').valid, false);
  assert.equal(sanitizeWindowsFolderName('Máy khoan: 18V* .'), 'Máy khoan- 18V-');
  assert.equal(validateFolderName('CON').valid, false);
  assert.equal(sanitizeWindowsFolderName('CON'), 'CON_folder');
  assert.equal(validateFolderName('Bộ khoan 18V hợp lệ').valid, true);
});

test('scans parent folder, filters only images, ignores non-image folders, and natural-sorts', () => {
  const tmp = createTempDir();
  try {
    const parent = createSampleParentFolder(tmp, 12);
    const scanned = scanParentFolder(parent);

    assert.equal(scanned.validFolders.length, 12);
    assert.equal(scanned.emptyFolders.length, 1);
    assert.equal(scanned.emptyFolders[0].sourceName, 'Folder_Khong_Co_Anh');
    assert.equal(scanned.rootLooseImagesCount, 1);
    // Natural sort: San pham 1, San pham 2, ..., San pham 10, San pham 11, San pham 12
    assert.equal(scanned.validFolders[0].sourceName, 'San pham 1');
    assert.equal(scanned.validFolders[1].sourceName, 'San pham 2');
    assert.equal(scanned.validFolders[9].sourceName, 'San pham 10');
    // San pham 1 has 2 direct images + 1 nested image = 3 images
    assert.equal(scanned.validFolders[0].imageCount, 3);
    assert.equal(scanned.totalImages, 12 * 2 + 1);
    assert.ok(scanned.skippedExtensions['.mp4'] === 12);
    assert.ok(scanned.skippedExtensions['.pdf'] === 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('splits into max 25 subfolders per group only when exceeding 25 folders', () => {
  const tmp = createTempDir();
  try {
    const parentSmall = createSampleParentFolder(tmp, 10);
    const scanSmall = scanParentFolder(parentSmall);
    const planSmall = buildDistributionPlan(scanSmall.validFolders, { maxPerGroup: 25 });
    assert.equal(planSmall.shouldSplit, false);
    assert.equal(planSmall.groups.length, 1);
    assert.equal(planSmall.groups[0].groupName, null);
    assert.equal(planSmall.groups[0].folderCount, 10);

    const tmpLarge = createTempDir('haravan-org-large-');
    try {
      const parentLarge = createSampleParentFolder(tmpLarge, 60);
      const scanLarge = scanParentFolder(parentLarge);
      const planLarge = buildDistributionPlan(scanLarge.validFolders, { maxPerGroup: 25, groupPrefix: 'Phan_' });
      assert.equal(planLarge.shouldSplit, true);
      assert.equal(planLarge.groups.length, 3);
      assert.deepEqual(
        planLarge.groups.map((g) => [g.groupName, g.folderCount]),
        [['Phan_01', 25], ['Phan_02', 25], ['Phan_03', 10]],
      );
    } finally {
      fs.rmSync(tmpLarge, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('exports Excel (.xlsx) with unique folder_id, edits & reorders rows + formula, imports back accurately', async () => {
  const tmp = createTempDir();
  try {
    const parent = createSampleParentFolder(tmp, 4);
    const service = new FolderOrganizerService();
    service.scan(parent);

    const exportData = service.getDataForExcelExport();
    const { buffer, fileName } = await exportFoldersToExcelBuffer(exportData);
    assert.ok(Buffer.isBuffer(buffer) && buffer.length > 0);
    assert.match(fileName, /\.xlsx$/);

    // Load exported Excel, modify names (including formula result), reorder rows, skip one, add unknown ID
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buffer);
    const ws = wb.getWorksheet('Danh_sach_folder');
    assert.ok(ws);

    const rowsData = [];
    for (let r = 2; r <= ws.rowCount; r += 1) {
      rowsData.push({
        folderId: String(ws.getRow(r).getCell(1).value),
        sourceName: String(ws.getRow(r).getCell(3).value),
      });
    }
    assert.equal(rowsData.length, 4);

    // Rewrite rows in reversed order with renames & formula
    for (let i = 0; i < rowsData.length; i += 1) {
      const reversed = rowsData[rowsData.length - 1 - i];
      const row = ws.getRow(i + 2);
      row.getCell(1).value = reversed.folderId;
      row.getCell(3).value = reversed.sourceName;
      if (reversed.sourceName === 'San pham 1') {
        row.getCell(5).value = 'SKU-001 May Khoan Pin';
      } else if (reversed.sourceName === 'San pham 2') {
        // Simulate Excel formula cell with cached result
        row.getCell(5).value = { formula: '"SKU-002 "&C3', result: 'SKU-002 May Mai Goc' };
      } else if (reversed.sourceName === 'San pham 3') {
        // Blank newName -> keep original name
        row.getCell(5).value = '';
      } else if (reversed.sourceName === 'San pham 4') {
        row.getCell(5).value = 'SKU-004 Bo Qua';
        row.getCell(6).value = 'x';
      }
    }
    // Add an unknown ID row
    ws.addRow(['FLD-DEADBEEF', 99, 'Khong ton tai', 1, 'Ten la', '', '']);

    const editedBuffer = Buffer.from(await wb.xlsx.writeBuffer());
    const parsed = await parseRenameExcelBuffer(editedBuffer, 'edited.xlsx');
    assert.equal(parsed.rows.length, 5);

    const applied = service.applyExcelImport(parsed.rows, { sortBy: 'excelOrder' });
    assert.equal(applied.importSummary.matchedCount, 4);
    assert.equal(applied.importSummary.renamedCount, 2);
    assert.equal(applied.importSummary.unchangedCount, 1);
    assert.equal(applied.importSummary.skippedMarkedCount, 1);
    assert.equal(applied.importSummary.unknownIds.length, 1);
    assert.equal(applied.plan.totalActiveFolders, 3);

    const bySource = new Map(applied.plan.allItems.map((f) => [f.sourceName, f]));
    assert.equal(bySource.get('San pham 1').newName, 'SKU-001 May Khoan Pin');
    assert.equal(bySource.get('San pham 2').newName, 'SKU-002 May Mai Goc');
    assert.equal(bySource.get('San pham 3').newName, 'San pham 3');
    assert.equal(bySource.get('San pham 4').skip, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('detects duplicate new names, blocks output inside source, and executes split copy with renamed folders', async () => {
  const tmp = createTempDir();
  try {
    const parent = createSampleParentFolder(tmp, 27);
    const outputInside = path.join(parent, 'output-inside');
    assert.equal(isSubPath(parent, outputInside), true);
    assert.equal(isSubPath(parent, parent), true);

    const service = new FolderOrganizerService();
    const initial = service.scan(parent, { maxPerGroup: 25, groupPrefix: 'Phan_' });
    const firstId = initial.plan.allItems[0].folderId;
    const secondId = initial.plan.allItems[1].folderId;

    // Set duplicate target names -> validation must fail unless autoResolveDuplicates is enabled
    const dupState = service.updateFolders([
      { folderId: firstId, newName: 'Trung_Ten_SP' },
      { folderId: secondId, newName: 'trung_ten_sp' },
    ]);
    assert.equal(dupState.plan.validation.valid, false);
    assert.equal(dupState.plan.validation.duplicateGroups.length, 1);

    // Must reject output inside source
    await assert.rejects(
      () => service.startJob({ outputDir: outputInside, autoResolveDuplicates: true }),
      /không được trùng hoặc nằm bên trong/,
    );

    // Enable autoResolveDuplicates and run into safe output dir
    const outputDir = path.join(tmp, 'Ket_Qua_Anh');
    await service.startJob({
      outputDir,
      mode: 'copy',
      maxPerGroup: 25,
      groupPrefix: 'Phan_',
      autoResolveDuplicates: true,
      flattenImages: true,
      conflictMode: 'rename',
    });
    await service.activePromise;

    const snap = service.getSnapshot();
    assert.equal(snap.status, 'completed');
    assert.equal(snap.totalFolders, 27);
    assert.equal(snap.processedFolders, 27);
    assert.equal(snap.failedImages, 0);
    assert.equal(snap.copiedImages, 27 * 2 + 1);

    // Verify directory layout: Phan_01 (25 folders) & Phan_02 (2 folders)
    const phan01 = fs.readdirSync(path.join(outputDir, 'Phan_01'));
    const phan02 = fs.readdirSync(path.join(outputDir, 'Phan_02'));
    assert.equal(phan01.length, 25);
    assert.equal(phan02.length, 2);

    const allCreatedFolderNames = [...phan01, ...phan02];
    assert.ok(allCreatedFolderNames.includes('Trung_Ten_SP'));
    assert.ok(allCreatedFolderNames.includes('trung_ten_sp (2)'));

    // Verify only image files copied & duplicate image filename inside San pham 1 renamed to anh-1 (2).jpg
    const firstResult = snap.results.find((r) => r.folderId === firstId);
    assert.ok(firstResult);
    const copiedFiles = fs.readdirSync(firstResult.destFolderPath).sort();
    assert.deepEqual(copiedFiles, ['anh-1 (2).jpg', 'anh-1.jpg', 'anh-2.png']);

    // Verify CSV report export
    const csv = service.exportReport('csv');
    assert.match(csv.body, /folder_id,ten_folder_goc,ten_folder_moi/);
    assert.match(csv.body, /Trung_Ten_SP/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('organizer HTTP API endpoints support scan, Excel export/import, and execution end-to-end', async () => {
  const tmp = createTempDir();
  const organizer = new FolderOrganizerService();
  const middleware = createApiMiddleware(undefined, {
    organizer,
    openFolder: (folderPath) => ({ opened: true, folderPath }),
  });

  const server = http.createServer((req, res) => {
    middleware(req, res, () => {
      res.statusCode = 404;
      res.end('not found');
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const parent = createSampleParentFolder(tmp, 3);

    // 1. Scan
    const scanRes = await fetch(`${baseUrl}/api/organizer/scan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceDir: parent, maxPerGroup: 25 }),
    });
    const scanJson = await scanRes.json();
    assert.equal(scanRes.status, 200);
    assert.equal(scanJson.ok, true);
    assert.equal(scanJson.plan.totalActiveFolders, 3);

    // 2. Export Excel
    const expRes = await fetch(`${baseUrl}/api/organizer/excel/export`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(expRes.status, 200);
    const xlsxBuf = Buffer.from(await expRes.arrayBuffer());

    // Edit one row via ExcelJS
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(xlsxBuf);
    const ws = wb.getWorksheet('Danh_sach_folder');
    ws.getRow(2).getCell(5).value = 'API_Renamed_Folder';
    const editedBuf = Buffer.from(await wb.xlsx.writeBuffer());

    // 3. Import Excel
    const impRes = await fetch(`${baseUrl}/api/organizer/excel/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fileName: 'rename.xlsx',
        contentBase64: editedBuf.toString('base64'),
      }),
    });
    const impJson = await impRes.json();
    assert.equal(impRes.status, 200);
    assert.equal(impJson.importSummary.renamedCount, 1);

    // 4. Start execution
    const outDir = path.join(tmp, 'API_Output');
    const startRes = await fetch(`${baseUrl}/api/organizer/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ outputDir: outDir, mode: 'copy' }),
    });
    assert.equal(startRes.status, 202);
    await organizer.activePromise;

    const statusRes = await fetch(`${baseUrl}/api/organizer/status`);
    const statusJson = await statusRes.json();
    assert.equal(statusJson.state.status, 'completed');
    assert.ok(fs.existsSync(path.join(outDir, 'API_Renamed_Folder')));
  } finally {
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
