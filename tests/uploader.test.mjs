import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import {
  HaravanUploaderService,
  classifyBatchOutcome,
  cleanFolderPath,
  extractCdnPrefix,
  extractCdnShopId,
  extractFileNameFromUploadRequest,
  extractFileRecordsFromJson,
  formatHistoryExport,
  isHaravanLoginUrl,
  loadUploadHistory,
  loadUploadHistoryStore,
  matchServerFileRecord,
  normalizeHaravanFilesUrl,
  scanImagesRecursive,
  stripHaravanDuplicateHash,
} from '../src/haravanUploader.mjs';
import { HaravanSitesStore } from '../src/haravanSitesStore.mjs';
import { createApiMiddleware } from '../src/apiMiddleware.mjs';

function createTempWorkspace() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'haravan-standalone-test-'));
}

function createFakeContext({
  pageUrl = 'https://minhtriet-com-vn.myharavan.com/admin/settings/files',
  onGoto,
  onSetInputFiles,
  onEvaluate,
} = {}) {
  const pageEvents = new EventEmitter();
  let currentUrl = pageUrl;
  let closed = false;

  const page = {
    url: () => currentUrl,
    isClosed: () => closed,
    goto: async (url) => {
      if (onGoto) {
        await onGoto(url, pageEvents);
      }
    },
    bringToFront: async () => {},
    on: (event, fn) => pageEvents.on(event, fn),
    off: (event, fn) => pageEvents.off(event, fn),
    evaluate: onEvaluate ? (fn, arg) => onEvaluate(fn, arg) : undefined,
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
      sheetsSync: null,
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

test('helper utilities parse multipart filenames, Haravan JSON records, freshness, and anonymous errors', () => {
  const req1 = {
    postDataBuffer: () => Buffer.from('------WebKit\r\nContent-Disposition: form-data; name="file"; filename="khoan-pin.jpg"\r\n'),
  };
  assert.equal(extractFileNameFromUploadRequest(req1), 'khoan-pin.jpg');

  const req2 = {
    postData: () => 'Content-Disposition: form-data; name="file"; filename*=UTF-8\'\'may-cat-%C3%B4ng.jpg\r\n',
  };
  assert.equal(extractFileNameFromUploadRequest(req2), 'may-cat-ông.jpg');

  assert.equal(
    extractCdnPrefix('https://cdn.hstatic.net/files/1000033760/file/test.jpg'),
    'https://cdn.hstatic.net/files/1000033760/file/',
  );

  const nowIso = new Date().toISOString();
  const oldIso = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();
  const records = extractFileRecordsFromJson({
    data: {
      data: [
        { id: 101, fileName: 'sp-1.jpg', url: 'https://cdn.hstatic.net/files/1000033760/file/sp-1.jpg', size: 1234, createdDate: oldIso },
        { id: 102, fileName: 'sp-1.jpg', url: 'https://cdn.hstatic.net/files/1000033760/file/sp-1.jpg?v=2', size: 1234, createdDate: nowIso },
      ],
    },
  });
  assert.equal(records.length, 2);

  // Fresh timestamp guard rejects old record and picks recent one
  const matched = matchServerFileRecord(
    { fileName: 'sp-1.jpg', size: 1234 },
    records,
    { minTimestampMs: Date.now() - 60000, requireFreshTimestamp: true },
  );
  assert.equal(matched?.id, 102);

  // Anonymous 502 error (fileName: null) must NEVER drop files from uncertain list
  const batchFiles = [
    { fileName: 'a.jpg', fullPath: '/tmp/a.jpg', relativePath: 'a.jpg', size: 10 },
    { fileName: 'b.jpg', fullPath: '/tmp/b.jpg', relativePath: 'b.jpg', size: 10 },
    { fileName: 'c.jpg', fullPath: '/tmp/c.jpg', relativePath: 'c.jpg', size: 10 },
  ];
  const classified = classifyBatchOutcome(batchFiles, {
    results: [
      { ok: true, uncertain: false, fileName: 'a.jpg', url: 'https://cdn.hstatic.net/files/1/file/a.jpg', id: 1 },
      { ok: false, uncertain: true, fileName: null, status: 502, error: 'HTTP 502' },
      { ok: false, uncertain: false, fileName: 'c.jpg', status: 413, error: 'File quá lớn' },
    ],
    timedOut: false,
  });
  assert.equal(classified.confirmed.length, 1);
  assert.equal(classified.definiteFailed.length, 1);
  assert.equal(classified.definiteFailed[0].file.fileName, 'c.jpg');
  assert.equal(classified.uncertain.length, 1);
  assert.equal(classified.uncertain[0].file.fileName, 'b.jpg');
  assert.equal(classified.uncertain[0].error, 'HTTP 502');
});

test('verifies images that landed on Haravan despite requestfailed and timeout without duplicate uploads', async () => {
  const tmpDir = createTempWorkspace();
  try {
    const imgDir = path.join(tmpDir, 'imgs');
    fs.mkdirSync(imgDir, { recursive: true });
    for (let i = 1; i <= 3; i++) {
      fs.writeFileSync(path.join(imgDir, `anh-${i}.jpg`), `payload-${i}`);
    }

    const historyPath = path.join(tmpDir, 'upload-history.json');
    const serverFiles = [];
    let setInputFilesCalls = 0;

    const service = new HaravanUploaderService({
      historyPath,
      profileDir: path.join(tmpDir, '.haravan-profile'),
      batchDelayMs: 0,
      batchIdleTimeoutMs: 120,
      batchTimeoutMs: 250,
      gracePeriodMs: 10,
      verifyDelayMs: 10,
      retryDelaysMs: [10, 10],
      launchContext: async () => createFakeContext({
        onGoto: async (_url, pageEvents) => {
          // Simulate Haravan admin page loading its file list API (passively discovered)
          pageEvents.emit('response', {
            url: () => 'https://minhtriet-com-vn.myharavan.com/admin/call/com_api/files/media/storage?page=1&limit=25',
            request: () => ({ method: () => 'GET' }),
            ok: () => true,
            status: () => 200,
            headers: () => ({ 'content-type': 'application/json' }),
            json: async () => ({
              data: {
                data: [
                  {
                    id: 1000,
                    fileName: 'existing.jpg',
                    url: 'https://cdn.hstatic.net/files/1000033760/file/existing.jpg',
                    createdDate: '2026-11-01T00:00:00.000Z',
                  },
                ],
              },
            }),
          });
        },
        onSetInputFiles: async (filePaths, pageEvents) => {
          setInputFilesCalls++;
          const nowIso = new Date().toISOString();
          for (const filePath of filePaths) {
            const fileName = path.basename(filePath);
            if (fileName === 'anh-1.jpg') {
              queueMicrotask(() => {
                pageEvents.emit('response', {
                  url: () => 'https://minhtriet-com-vn.myharavan.com/admin/call/com_api/files/media/storage/upload',
                  request: () => ({ method: () => 'POST' }),
                  ok: () => true,
                  status: () => 200,
                  json: async () => ({
                    data: {
                      data: {
                        id: 2001,
                        fileName,
                        url: `https://cdn.hstatic.net/files/1000033760/file/${fileName}`,
                        createdDate: nowIso,
                      },
                      hasError: false,
                    },
                  }),
                });
              });
            } else if (fileName === 'anh-2.jpg') {
              // Server saved it, but connection reset before response reached browser
              serverFiles.push({
                id: 2002,
                fileName,
                url: `https://cdn.hstatic.net/files/1000033760/file/${fileName}`,
                size: 9,
                createdDate: nowIso,
              });
              queueMicrotask(() => {
                pageEvents.emit('requestfailed', {
                  url: () => 'https://minhtriet-com-vn.myharavan.com/admin/call/com_api/files/media/storage/upload',
                  method: () => 'POST',
                  postData: () => `filename="${fileName}"`,
                  failure: () => ({ errorText: 'net::ERR_CONNECTION_RESET' }),
                });
              });
            } else if (fileName === 'anh-3.jpg') {
              // Server saved it, but browser never got any response (timeout)
              serverFiles.push({
                id: 2003,
                fileName,
                url: `https://cdn.hstatic.net/files/1000033760/file/${fileName}`,
                size: 9,
                createdDate: nowIso,
              });
            }
          }
        },
        onEvaluate: async (_fn, arg) => {
          if (typeof arg === 'string' && arg.includes('/files/media/storage')) {
            return {
              ok: true,
              status: 200,
              json: { data: { data: serverFiles } },
            };
          }
          return null;
        },
      }),
    });

    await service.startUpload({ folderPath: imgDir, batchSize: 10, skipUploaded: true, headless: true, autoRetry: true });
    await service.activeUploadPromise;

    const snap = service.getSnapshot();
    assert.equal(snap.status, 'completed');
    assert.equal(snap.uploadedCount, 3);
    assert.equal(snap.verifiedCount, 2);
    assert.equal(snap.failedCount, 0);
    assert.equal(snap.failedFiles.length, 0);
    assert.equal(setInputFilesCalls, 1);

    const history = loadUploadHistory(historyPath);
    assert.equal(history['anh-1.jpg'].id, 2001);
    assert.equal(history['anh-2.jpg'].id, 2002);
    assert.equal(history['anh-3.jpg'].id, 2003);
    assert.ok(snap.latestLogs.some((l) => l.level === 'verified' && l.fileName === 'anh-2.jpg'));
    assert.ok(snap.latestLogs.some((l) => l.level === 'verified' && l.fileName === 'anh-3.jpg'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('falls back to CDN HEAD verification, rejects stale files in overwrite mode, and auto-retries genuinely missing files', async () => {
  const tmpDir = createTempWorkspace();
  try {
    const imgDir = path.join(tmpDir, 'imgs');
    fs.mkdirSync(imgDir, { recursive: true });
    fs.writeFileSync(path.join(imgDir, 'ok-1.jpg'), '1111111111');
    fs.writeFileSync(path.join(imgDir, 'cdn-fresh.jpg'), '2222222222');
    fs.writeFileSync(path.join(imgDir, 'stale-retry.jpg'), '3333333333');

    const historyPath = path.join(tmpDir, 'upload-history.json');
    let attemptCount = 0;

    const service = new HaravanUploaderService({
      historyPath,
      profileDir: path.join(tmpDir, '.haravan-profile'),
      batchDelayMs: 0,
      batchIdleTimeoutMs: 120,
      batchTimeoutMs: 250,
      gracePeriodMs: 10,
      verifyAttempts: 1,
      verifyDelayMs: 10,
      autoRetryMax: 2,
      retryDelaysMs: [10, 10],
      networkCheckRetries: 1,
      networkCheckIntervalMs: 10,
      fetchImpl: async (url) => {
        const str = String(url);
        if (str.includes('cdn-fresh.jpg')) {
          return {
            ok: true,
            status: 200,
            headers: new Map([
              ['content-type', 'image/jpeg'],
              ['last-modified', new Date().toUTCString()],
              ['content-length', '10'],
            ]),
          };
        }
        if (str.includes('stale-retry.jpg')) {
          // Old file from 5 days ago -> must NOT be verified in overwrite mode!
          return {
            ok: true,
            status: 200,
            headers: new Map([
              ['content-type', 'image/jpeg'],
              ['last-modified', new Date(Date.now() - 5 * 24 * 60 * 60 * 1000).toUTCString()],
              ['content-length', '10'],
            ]),
          };
        }
        return { ok: false, status: 404, headers: new Map() };
      },
      launchContext: async () => createFakeContext({
        onSetInputFiles: async (filePaths, pageEvents) => {
          attemptCount++;
          const nowIso = new Date().toISOString();
          for (const filePath of filePaths) {
            const fileName = path.basename(filePath);
            if (fileName === 'ok-1.jpg' || (fileName === 'stale-retry.jpg' && attemptCount >= 2)) {
              queueMicrotask(() => {
                pageEvents.emit('response', {
                  url: () => 'https://minhtriet-com-vn.myharavan.com/admin/call/com_api/files/media/storage/upload',
                  request: () => ({ method: () => 'POST' }),
                  ok: () => true,
                  status: () => 200,
                  json: async () => ({
                    data: {
                      data: {
                        id: attemptCount * 100,
                        fileName,
                        url: `https://cdn.hstatic.net/files/1000033760/file/${fileName}`,
                        createdDate: nowIso,
                      },
                      hasError: false,
                    },
                  }),
                });
              });
            } else if (fileName === 'cdn-fresh.jpg') {
              // HTTP 502 with HTML body -> json() throws and fileName is null
              queueMicrotask(() => {
                pageEvents.emit('response', {
                  url: () => 'https://minhtriet-com-vn.myharavan.com/admin/call/com_api/files/media/storage/upload',
                  request: () => ({ method: () => 'POST' }),
                  ok: () => false,
                  status: () => 502,
                  json: async () => { throw new Error('Unexpected token < in JSON'); },
                });
              });
            } else if (fileName === 'stale-retry.jpg') {
              queueMicrotask(() => {
                pageEvents.emit('requestfailed', {
                  url: () => 'https://minhtriet-com-vn.myharavan.com/admin/call/com_api/files/media/storage/upload',
                  method: () => 'POST',
                  postData: () => `filename="${fileName}"`,
                  failure: () => ({ errorText: 'net::ERR_TIMED_OUT' }),
                });
              });
            }
          }
        },
      }),
    });

    await service.startUpload({ folderPath: imgDir, batchSize: 10, skipUploaded: false, headless: true, autoRetry: true });
    await service.activeUploadPromise;

    const snap = service.getSnapshot();
    assert.equal(snap.uploadedCount, 3);
    assert.equal(snap.verifiedCount, 1);
    assert.equal(snap.retriedSuccessCount, 1);
    assert.equal(snap.failedCount, 0);
    assert.equal(attemptCount, 2);

    const history = loadUploadHistory(historyPath);
    assert.equal(history['cdn-fresh.jpg'].url, 'https://cdn.hstatic.net/files/1000033760/file/cdn-fresh.jpg');
    assert.equal(history['stale-retry.jpg'].url, 'https://cdn.hstatic.net/files/1000033760/file/stale-retry.jpg');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('pre-verifies failed files before manual retryFailedOnly so already-uploaded files are never duplicated', async () => {
  const tmpDir = createTempWorkspace();
  try {
    const imgDir = path.join(tmpDir, 'imgs');
    fs.mkdirSync(imgDir, { recursive: true });
    fs.writeFileSync(path.join(imgDir, 'missed-1.jpg'), 'aaaa');
    fs.writeFileSync(path.join(imgDir, 'missed-2.jpg'), 'bbbb');

    const historyPath = path.join(tmpDir, 'upload-history.json');
    let runPhase = 1;
    let uploadedInPhase2 = [];

    const service = new HaravanUploaderService({
      historyPath,
      profileDir: path.join(tmpDir, '.haravan-profile'),
      batchDelayMs: 0,
      batchIdleTimeoutMs: 100,
      batchTimeoutMs: 150,
      gracePeriodMs: 10,
      verifyAttempts: 1,
      verifyDelayMs: 10,
      autoRetryMax: 0,
      networkCheckRetries: 0,
      verifyOnServer: async () => {
        // In run 1, outage prevents verifying; in run 2, missed-1.jpg is already on server!
        if (runPhase === 1) return [];
        return [
          {
            id: 9001,
            fileName: 'missed-1.jpg',
            url: 'https://cdn.hstatic.net/files/1000033760/file/missed-1.jpg',
            createdDate: new Date().toISOString(),
          },
        ];
      },
      launchContext: async () => createFakeContext({
        onSetInputFiles: async (filePaths, pageEvents) => {
          if (runPhase === 1) {
            for (const filePath of filePaths) {
              const fileName = path.basename(filePath);
              queueMicrotask(() => {
                pageEvents.emit('requestfailed', {
                  url: () => 'https://minhtriet-com-vn.myharavan.com/admin/call/com_api/files/media/storage/upload',
                  method: () => 'POST',
                  postData: () => `filename="${fileName}"`,
                  failure: () => ({ errorText: 'net::ERR_INTERNET_DISCONNECTED' }),
                });
              });
            }
            return;
          }

          uploadedInPhase2.push(...filePaths.map((fp) => path.basename(fp)));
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
                      id: 9002,
                      fileName,
                      url: `https://cdn.hstatic.net/files/1000033760/file/${fileName}`,
                      createdDate: new Date().toISOString(),
                    },
                    hasError: false,
                  },
                }),
              });
            });
          }
        },
      }),
    });

    await service.startUpload({ folderPath: imgDir, batchSize: 10, skipUploaded: true, headless: true, autoRetry: false });
    await service.activeUploadPromise;
    assert.equal(service.getSnapshot().failedCount, 2);

    runPhase = 2;
    await service.startUpload({ folderPath: imgDir, batchSize: 10, skipUploaded: true, headless: true, retryFailedOnly: true });
    await service.activeUploadPromise;

    const snap2 = service.getSnapshot();
    assert.equal(snap2.uploadedCount, 2);
    assert.equal(snap2.verifiedCount, 1);
    assert.equal(snap2.failedCount, 0);
    // Only missed-2.jpg should have been uploaded in phase 2; missed-1.jpg was recovered via pre-verification
    assert.deepEqual(uploadedInPhase2, ['missed-2.jpg']);

    const history = loadUploadHistory(historyPath);
    assert.equal(history['missed-1.jpg'].id, 9001);
    assert.equal(history['missed-2.jpg'].id, 9002);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('isolates upload history per shop so images uploaded to shop A are never skipped on shop B', async () => {
  const tmpDir = createTempWorkspace();
  try {
    const imgDir = path.join(tmpDir, 'products');
    fs.mkdirSync(imgDir, { recursive: true });
    fs.writeFileSync(path.join(imgDir, 'den-cong-truong.jpg'), 'img-a');
    fs.writeFileSync(path.join(imgDir, 'pin-gan-tren-den.jpg'), 'img-b');

    const shopA = 'https://minhtriet-com-vn.myharavan.com/admin/settings/files';
    const shopB = 'https://nppminhtam3979.myharavan.com/admin/settings/files';
    const historyPath = path.join(tmpDir, 'upload-history.json');
    const sitesStore = new HaravanSitesStore({ filePath: path.join(tmpDir, 'haravan-sites.json') });
    sitesStore.create({ name: 'Minh Tâm', url: shopB });

    let activeCdnId = '1000033760';
    let currentShopOrigin = 'https://minhtriet-com-vn.myharavan.com';

    const service = new HaravanUploaderService({
      historyPath,
      profileDir: path.join(tmpDir, '.haravan-profile'),
      sitesStore,
      batchDelayMs: 0,
      launchContext: async () => createFakeContext({
        pageUrl: `${currentShopOrigin}/admin/settings/files`,
        onSetInputFiles: async (filePaths, pageEvents) => {
          for (const filePath of filePaths) {
            const fileName = path.basename(filePath);
            const cdnId = activeCdnId;
            const origin = currentShopOrigin;
            queueMicrotask(() => {
              pageEvents.emit('response', {
                url: () => `${origin}/admin/call/com_api/files/media/storage/upload`,
                request: () => ({ method: () => 'POST' }),
                ok: () => true,
                status: () => 200,
                json: async () => ({
                  data: {
                    data: {
                      id: Number(cdnId.slice(-4)) + fileName.length,
                      fileName,
                      url: `https://cdn.hstatic.net/files/${cdnId}/file/${fileName}`,
                      createdDate: new Date().toISOString(),
                    },
                    hasError: false,
                  },
                }),
              });
            });
          }
        },
      }),
    });

    // 1. Upload both images to Shop A (CDN 1000033760)
    await service.startUpload({ shopUrl: shopA, folderPath: imgDir, batchSize: 10, skipUploaded: true, headless: true });
    await service.activeUploadPromise;
    assert.equal(service.getSnapshot().uploadedCount, 2);

    // 2. Scan same folder for Shop B -> MUST NOT skip images from Shop A!
    const scanB = service.scanFolder(imgDir, { skipUploaded: true, shopUrl: shopB });
    assert.equal(scanB.uploadedCount, 0);
    assert.equal(scanB.pendingCount, 2);
    assert.equal(scanB.inOtherShopsCount, 2);

    // 3. Upload same folder to Shop B (CDN 200000974622) -> uploads both!
    activeCdnId = '200000974622';
    currentShopOrigin = 'https://nppminhtam3979.myharavan.com';
    await service.startUpload({ shopUrl: shopB, folderPath: imgDir, batchSize: 10, skipUploaded: true, headless: true });
    await service.activeUploadPromise;
    assert.equal(service.getSnapshot().uploadedCount, 2);
    assert.equal(service.getSnapshot().skippedCount, 0);

    // 4. Verify both shops retained their own CDN URLs and auto-learned cdn_shop_id
    const histA = loadUploadHistory(historyPath, shopA);
    const histB = loadUploadHistory(historyPath, shopB);
    assert.equal(extractCdnShopId(histA['den-cong-truong.jpg'].url), '1000033760');
    assert.equal(extractCdnShopId(histB['den-cong-truong.jpg'].url), '200000974622');

    const sitesAfter = sitesStore.list();
    assert.equal(sitesAfter.find((s) => s.url === shopA).cdn_shop_id, '1000033760');
    assert.equal(sitesAfter.find((s) => s.url === shopB).cdn_shop_id, '200000974622');

    // 5. Per-shop export exports only that shop's CDN URLs
    const expA = service.exportHistory('csv', { shopUrl: shopA, scope: 'shop' });
    const expB = service.exportHistory('csv', { shopUrl: shopB, scope: 'shop' });
    assert.ok(expA.body.includes('1000033760') && !expA.body.includes('200000974622'));
    assert.ok(expB.body.includes('200000974622') && !expB.body.includes('1000033760'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('auto-migrates legacy flat v1 upload-history.json by CDN shop ID, supports bind-cdn API, and auto-claims on live run', async () => {
  const tmpDir = createTempWorkspace();
  try {
    const imgDir = path.join(tmpDir, 'imgs');
    fs.mkdirSync(imgDir, { recursive: true });
    fs.writeFileSync(path.join(imgDir, 'old-shop-a.jpg'), 'a');
    fs.writeFileSync(path.join(imgDir, 'new-shop-a.jpg'), 'b');
    fs.writeFileSync(path.join(imgDir, 'old-shop-b.jpg'), 'c');

    // Write legacy v1 flat history mixing two different CDN shop IDs
    const historyPath = path.join(tmpDir, 'upload-history.json');
    fs.writeFileSync(historyPath, JSON.stringify({
      'old-shop-a.jpg': {
        uploadedAt: '2026-11-22T04:18:53.000Z',
        url: 'https://cdn.hstatic.net/files/1000033760/file/old-shop-a.jpg',
        id: 11,
        relativePath: 'old-shop-a.jpg',
      },
      'old-shop-b.jpg': {
        uploadedAt: '2026-11-22T04:52:55.000Z',
        url: 'https://cdn.hstatic.net/files/200000974622/file/old-shop-b.jpg',
        id: 22,
        relativePath: 'old-shop-b.jpg',
      },
    }, null, 2));

    const shopA = 'https://minhtriet-com-vn.myharavan.com/admin/settings/files';
    const shopB = 'https://nppminhtam3979.myharavan.com/admin/settings/files';
    const sitesStore = new HaravanSitesStore({ filePath: path.join(tmpDir, 'haravan-sites.json') });
    const createdB = sitesStore.create({ name: 'Minh Tâm', url: shopB });

    const uploadedOnShopA = [];
    const service = new HaravanUploaderService({
      historyPath,
      profileDir: path.join(tmpDir, '.haravan-profile'),
      sitesStore,
      batchDelayMs: 0,
      launchContext: async () => createFakeContext({
        pageUrl: shopA,
        onGoto: async (_url, pageEvents) => {
          // Haravan page reveals Shop A's CDN ID 1000033760 before batch 1
          pageEvents.emit('response', {
            url: () => 'https://minhtriet-com-vn.myharavan.com/admin/call/com_api/files/media/storage?page=1&limit=25',
            request: () => ({ method: () => 'GET' }),
            ok: () => true,
            status: () => 200,
            headers: () => ({ 'content-type': 'application/json' }),
            json: async () => ({
              data: {
                data: [{
                  id: 11,
                  fileName: 'old-shop-a.jpg',
                  url: 'https://cdn.hstatic.net/files/1000033760/file/old-shop-a.jpg',
                  createdDate: '2026-11-22T04:18:53.000Z',
                }],
              },
            }),
          });
        },
        onSetInputFiles: async (filePaths, pageEvents) => {
          for (const filePath of filePaths) {
            const fileName = path.basename(filePath);
            uploadedOnShopA.push(fileName);
            queueMicrotask(() => {
              pageEvents.emit('response', {
                url: () => 'https://minhtriet-com-vn.myharavan.com/admin/call/com_api/files/media/storage/upload',
                request: () => ({ method: () => 'POST' }),
                ok: () => true,
                status: () => 200,
                json: async () => ({
                  data: {
                    data: {
                      id: 100 + uploadedOnShopA.length,
                      fileName,
                      url: `https://cdn.hstatic.net/files/1000033760/file/${fileName}`,
                      createdDate: new Date().toISOString(),
                    },
                    hasError: false,
                  },
                }),
              });
            });
          }
        },
      }),
    });

    // Bind Shop B via HTTP bind-cdn endpoint (testing full API middleware)
    const middleware = createApiMiddleware(service, { sitesStore, sheetsSync: null });
    const server = http.createServer((req, res) => middleware(req, res, () => {
      res.statusCode = 404;
      res.end();
    }));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    try {
      const bindRes = await fetch(`http://127.0.0.1:${port}/api/haravan/sites/${createdB.site.id}/bind-cdn`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cdnShopId: 'https://cdn.hstatic.net/files/200000974622/file/old-shop-b.jpg' }),
      });
      const bindJson = await bindRes.json();
      assert.equal(bindRes.status, 200);
      assert.equal(bindJson.claimedCount, 1);
      assert.equal(bindJson.site.cdn_shop_id, '200000974622');
      // One-time v1 backup was created safely
      assert.equal(fs.existsSync(`${historyPath}.v1.backup.json`), true);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }

    // Now run upload on unlinked Shop A: auto-detects 1000033760, skips old-shop-a.jpg, uploads new-shop-a.jpg AND old-shop-b.jpg (never skipped because old-shop-b belongs to Shop B!)
    await service.startUpload({ shopUrl: shopA, folderPath: imgDir, batchSize: 10, skipUploaded: true, headless: true });
    await service.activeUploadPromise;

    assert.deepEqual(uploadedOnShopA.sort(), ['new-shop-a.jpg', 'old-shop-b.jpg']);
    assert.equal(service.getSnapshot().skippedCount, 1);

    const store = loadUploadHistoryStore(historyPath, { sites: sitesStore.list() });
    assert.equal(Object.keys(store.unassignedByCdnShopId).length, 0);
    assert.equal(Object.keys(loadUploadHistory(historyPath, shopA)).length, 3);
    assert.equal(Object.keys(loadUploadHistory(historyPath, shopB)).length, 1);

    // Bonus: Haravan duplicate hash stripping matches local filename cleanly
    assert.equal(
      stripHaravanDuplicateHash('may-khoan_a77c065e1ce446238329d930d39ea964.jpg'),
      'may-khoan.jpg',
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('skips retrying uncertain network errors by default so batches proceed without wasting time', async () => {
  const tmpDir = createTempWorkspace();
  try {
    const imgDir = path.join(tmpDir, 'imgs');
    fs.mkdirSync(imgDir, { recursive: true });
    fs.writeFileSync(path.join(imgDir, 'ok.jpg'), '1111');
    fs.writeFileSync(path.join(imgDir, 'err-skip.jpg'), '2222');

    const historyPath = path.join(tmpDir, 'upload-history.json');
    let setInputFilesCalls = 0;

    const service = new HaravanUploaderService({
      historyPath,
      profileDir: path.join(tmpDir, '.haravan-profile'),
      batchDelayMs: 0,
      gracePeriodMs: 10,
      verifyDelayMs: 10,
      fetchImpl: null,
      verifyOnServer: async () => [],
      launchContext: async () => createFakeContext({
        onSetInputFiles: async (filePaths, pageEvents) => {
          setInputFilesCalls++;
          for (const filePath of filePaths) {
            const fileName = path.basename(filePath);
            if (fileName === 'ok.jpg') {
              queueMicrotask(() => {
                pageEvents.emit('response', {
                  url: () => 'https://minhtriet-com-vn.myharavan.com/admin/call/com_api/files/media/storage/upload',
                  request: () => ({ method: () => 'POST' }),
                  ok: () => true,
                  status: () => 200,
                  json: async () => ({
                    data: {
                      data: {
                        id: 501,
                        fileName,
                        url: `https://cdn.hstatic.net/files/1000033760/file/${fileName}`,
                        createdDate: new Date().toISOString(),
                      },
                      hasError: false,
                    },
                  }),
                });
              });
            } else {
              queueMicrotask(() => {
                pageEvents.emit('requestfailed', {
                  url: () => 'https://minhtriet-com-vn.myharavan.com/admin/call/com_api/files/media/storage/upload',
                  method: () => 'POST',
                  postData: () => `filename="${fileName}"`,
                  failure: () => ({ errorText: 'net::ERR_CONNECTION_RESET' }),
                });
              });
            }
          }
        },
      }),
    });

    // autoRetry omitted -> defaults to false (skip without retrying)
    await service.startUpload({ folderPath: imgDir, batchSize: 10, skipUploaded: true, headless: true });
    await service.activeUploadPromise;

    const snap = service.getSnapshot();
    assert.equal(setInputFilesCalls, 1);
    assert.equal(snap.uploadedCount, 1);
    assert.equal(snap.failedCount, 1);
    assert.equal(snap.failedFiles.length, 1);
    assert.equal(snap.failedFiles[0].fileName, 'err-skip.jpg');
    assert.ok(snap.latestLogs.some((l) => l.fileName === 'err-skip.jpg' && l.message.includes('bỏ qua, không tải lại')));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
