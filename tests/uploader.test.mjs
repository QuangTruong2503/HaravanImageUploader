import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import {
  HaravanUploaderService,
  cleanFolderPath,
  formatHistoryExport,
  isHaravanLoginUrl,
  loadUploadHistory,
  normalizeHaravanFilesUrl,
  scanImagesRecursive,
} from '../src/haravanUploader.mjs';
import { HaravanSitesStore } from '../src/haravanSitesStore.mjs';
import { createApiMiddleware } from '../src/apiMiddleware.mjs';

function createTempWorkspace() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'haravan-standalone-test-'));
}

function createFakeContext({ pageUrl = 'https://minhtriet-com-vn.myharavan.com/admin/settings/files', onSetInputFiles } = {}) {
  const pageEvents = new EventEmitter();
  let currentUrl = pageUrl;
  let closed = false;

  const page = {
    url: () => currentUrl,
    isClosed: () => closed,
    goto: async () => {},
    bringToFront: async () => {},
    on: (event, fn) => pageEvents.on(event, fn),
    off: (event, fn) => pageEvents.off(event, fn),
    locator: () => ({
      first: () => ({
        waitFor: async () => {},
        setInputFiles: async (filePaths) => {
          if (onSetInputFiles) {
            await onSetInputFiles(filePaths, pageEvents);
          } else {
            for (const filePath of filePaths) {
              const fileName = path.basename(filePath);
              queueMicrotask(() => {
                pageEvents.emit('response', {
                  url: () => 'https://minhtriet-com-vn.myharavan.com/admin/call/com_api/files/media/storage/upload',
                  request: () => ({ method: () => 'POST' }),
                  ok: () => true,
                  status: () => 200,
                  json: async () => ({
                    data: {
                      data: {
                        id: Math.floor(Math.random() * 1000000),
                        fileName,
                        url: `https://cdn.hstatic.net/files/1000033760/file/${encodeURIComponent(fileName)}`,
                        createdDate: '2026-11-22T03:07:07.639Z',
                      },
                      hasError: false,
                      errorMessage: null,
                    },
                  }),
                });
              });
            }
          }
        },
      }),
    }),
  };

  const contextEvents = new EventEmitter();
  return {
    pages: () => [page],
    newPage: async () => page,
    on: (event, fn) => contextEvents.on(event, fn),
    close: async () => {
      closed = true;
      contextEvents.emit('close');
    },
  };
}

test('normalizes URLs, cleans Windows paths, and detects login redirects', () => {
  assert.equal(normalizeHaravanFilesUrl('himarket.myharavan.com'), 'https://himarket.myharavan.com/admin/settings/files');
  assert.equal(cleanFolderPath('"C:\\Users\\admin\\Desktop\\New folder (51)\\Result"'), 'C:\\Users\\admin\\Desktop\\New folder (51)\\Result');
  assert.equal(isHaravanLoginUrl('https://accounts.haravan.com/login'), true);
  assert.equal(isHaravanLoginUrl('https://minhtriet-com-vn.myharavan.com/admin/settings/files'), false);
});

test('scans nested Vietnamese folders, detects duplicates, uploads and skips on resume', async () => {
  const tmpDir = createTempWorkspace();
  try {
    const imgDir = path.join(tmpDir, 'New folder (51)', 'Result', 'Bộ khoan búa pin 18V');
    fs.mkdirSync(imgDir, { recursive: true });
    for (let i = 1; i <= 5; i++) {
      fs.writeFileSync(path.join(imgDir, `anh-${i}.jpg`), `img-${i}`);
    }

    const scanned = scanImagesRecursive(path.join(tmpDir, 'New folder (51)', 'Result'));
    assert.equal(scanned.files.length, 5);

    const historyPath = path.join(tmpDir, 'upload-history.json');
    const service = new HaravanUploaderService({
      historyPath,
      profileDir: path.join(tmpDir, '.haravan-profile'),
      batchDelayMs: 0,
      launchContext: async () => createFakeContext(),
    });

    await service.startUpload({ folderPath: imgDir, batchSize: 3, skipUploaded: true, headless: true });
    await service.activeUploadPromise;

    assert.equal(service.getSnapshot().uploadedCount, 5);
    assert.equal(Object.keys(loadUploadHistory(historyPath)).length, 5);

    const second = await service.startUpload({ folderPath: imgDir, batchSize: 3, skipUploaded: true, headless: true });
    assert.equal(second.skippedCount, 5);
    assert.equal(second.pendingTotal, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('HTTP middleware handles sites CRUD, folder picker, scan, and export', async () => {
  const tmpDir = createTempWorkspace();
  try {
    const imgDir = path.join(tmpDir, 'imgs');
    fs.mkdirSync(imgDir, { recursive: true });
    fs.writeFileSync(path.join(imgDir, 'sample.jpg'), 'data');

    const historyPath = path.join(tmpDir, 'upload-history.json');
    const csv = formatHistoryExport({ 'sample.jpg': { id: 1, url: 'https://cdn.hstatic.net/files/1/file/sample.jpg', uploadedAt: '2026-11-23T00:00:00Z' } }, 'csv');
    assert.ok(csv.body.startsWith('\uFEFFfileName,cdnUrl,id,uploadedAt'));

    const service = new HaravanUploaderService({ historyPath, profileDir: path.join(tmpDir, '.haravan-profile') });
    const sitesStore = new HaravanSitesStore({ filePath: path.join(tmpDir, 'haravan-sites.json') });
    const middleware = createApiMiddleware(service, {
      sitesStore,
      pickFolder: async () => ({ cancelled: false, folderPath: imgDir }),
    });

    const server = http.createServer((req, res) => middleware(req, res, () => {
      res.statusCode = 404;
      res.end();
    }));

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    try {
      const pickRes = await fetch(`http://127.0.0.1:${port}/api/haravan/pick-folder`, { method: 'POST', body: '{}' });
      assert.equal((await pickRes.json()).folderPath, imgDir);

      const createRes = await fetch(`http://127.0.0.1:${port}/api/haravan/sites`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Himarket', url: 'himarket.myharavan.com', isDefault: true }),
      });
      const created = await createRes.json();
      assert.equal(createRes.status, 201);
      assert.equal(created.sites.length, 2);

      const delRes = await fetch(`http://127.0.0.1:${port}/api/haravan/sites/${created.site.id}`, { method: 'DELETE' });
      assert.equal((await delRes.json()).sites.length, 1);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
