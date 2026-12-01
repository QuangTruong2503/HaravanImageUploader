import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { GoogleSheetsSyncService } from '../src/googleSheetsSync.mjs';
import { HaravanSitesStore } from '../src/haravanSitesStore.mjs';
import { HaravanUploaderService, loadUploadHistory } from '../src/haravanUploader.mjs';
import { createApiMiddleware } from '../src/apiMiddleware.mjs';

function createTempWorkspace() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'haravan-sheets-test-'));
}

function createMockAppsScriptServer() {
  const tabs = new Map(); // shopOrigin -> Map(fileName -> row)
  const runSummaries = [];
  let failNext = false;
  let returnLoginHtml = false;
  let secretToken = 'secret-123';

  const fetchImpl = async (_url, opts) => {
    if (failNext) {
      failNext = false;
      throw new Error('fetch failed: ECONNRESET');
    }
    if (returnLoginHtml) {
      return {
        ok: true,
        status: 200,
        text: async () => '<html><body>https://accounts.google.com/ServiceLogin</body></html>',
      };
    }

    const body = JSON.parse(opts.body || '{}');
    if (secretToken && body.token !== secretToken) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ ok: false, error: 'Sai mã bảo mật (SECRET_TOKEN).' }),
      };
    }

    if (body.action === 'ping') {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          ok: true,
          spreadsheetName: 'Haravan Upload Logs',
          spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/mock-sheet-id/edit',
          sheets: ['Danh_Sach_Shop', 'Lich_Su_Chay', ...tabs.keys()],
        }),
      };
    }

    if (body.action === 'push_batch') {
      const origin = String(body.shopOrigin || '').toLowerCase();
      if (!tabs.has(origin)) tabs.set(origin, new Map());
      const map = tabs.get(origin);
      let inserted = 0;
      let updated = 0;
      for (const row of body.rows || []) {
        const key = String(row.fileName || '').toLowerCase();
        if (!key) continue;
        if (map.has(key)) {
          const prev = map.get(key);
          if (!row.url && prev.url) continue;
          map.set(key, { ...row, shopOrigin: origin });
          updated++;
        } else {
          map.set(key, { ...row, shopOrigin: origin });
          inserted++;
        }
      }
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          ok: true,
          sheetName: body.shopName || origin,
          inserted,
          updated,
          totalRows: map.size,
        }),
      };
    }

    if (body.action === 'push_run_summary') {
      runSummaries.push(body);
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ ok: true, sheetName: 'Lich_Su_Chay' }),
      };
    }

    if (body.action === 'pull') {
      const out = [];
      const originsToRead = body.scope === 'all'
        ? [...tabs.keys()]
        : [String(body.shopOrigin || '').toLowerCase()];

      for (const origin of originsToRead) {
        const map = tabs.get(origin);
        if (!map) continue;
        for (const r of map.values()) {
          if (!r.url) continue;
          out.push([
            r.fileName,
            r.url,
            r.id ?? null,
            r.uploadedAt || '',
            r.relativePath || r.fileName,
            origin,
            r.cdnShopId || '',
          ]);
        }
      }
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          ok: true,
          scope: body.scope || 'shop',
          count: out.length,
          rows: out,
          spreadsheetName: 'Haravan Upload Logs',
          spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/mock-sheet-id/edit',
        }),
      };
    }

    return {
      ok: false,
      status: 400,
      text: async () => JSON.stringify({ ok: false, error: 'Unknown action' }),
    };
  };

  return {
    fetchImpl,
    tabs,
    runSummaries,
    setFailNext: (v) => { failNext = v; },
    setReturnLoginHtml: (v) => { returnLoginHtml = v; },
    setSecretToken: (t) => { secretToken = t; },
  };
}

function createFakeBrowserContext({ shopOrigin, cdnShopId, uploadedFilesOut }) {
  const pageEvents = new EventEmitter();
  const page = {
    url: () => `${shopOrigin}/admin/settings/files`,
    isClosed: () => false,
    goto: async () => {},
    bringToFront: async () => {},
    on: (ev, fn) => pageEvents.on(ev, fn),
    off: (ev, fn) => pageEvents.off(ev, fn),
    locator: () => ({
      first: () => ({
        waitFor: async () => {},
        setInputFiles: async (filePaths) => {
          for (const filePath of filePaths) {
            const fileName = path.basename(filePath);
            uploadedFilesOut.push(fileName);
            queueMicrotask(() => {
              pageEvents.emit('response', {
                url: () => `${shopOrigin}/admin/call/com_api/files/media/storage/upload`,
                request: () => ({ method: () => 'POST' }),
                ok: () => true,
                status: () => 200,
                json: async () => ({
                  data: {
                    data: {
                      id: 5000 + uploadedFilesOut.length,
                      fileName,
                      url: `https://cdn.hstatic.net/files/${cdnShopId}/file/${fileName}`,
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
    }),
  };

  return {
    pages: () => [page],
    newPage: async () => page,
    on: () => {},
    close: async () => {},
  };
}

test('GoogleSheetsSyncService tests connection, detects login HTML error, queues offline batches, and flushes', async () => {
  const tmpDir = createTempWorkspace();
  try {
    const mock = createMockAppsScriptServer();
    const sheets = new GoogleSheetsSyncService({
      cwd: tmpDir,
      fetchImpl: mock.fetchImpl,
    });

    // Reads Code.gs template cleanly
    const scriptCode = sheets.getAppsScriptSource();
    assert.ok(scriptCode.includes('function doPost'));
    assert.ok(scriptCode.includes('handlePushBatch'));

    // Detect HTML login page when Apps Script wasn't deployed as Anyone
    mock.setReturnLoginHtml(true);
    await assert.rejects(
      () => sheets.testConnection({ webAppUrl: 'https://script.google.com/macros/s/test/exec', secretToken: 'secret-123' }),
      /Bất kỳ ai \(Anyone\)/,
    );
    mock.setReturnLoginHtml(false);

    // Save config & test connection
    sheets.updateConfig({
      enabled: true,
      webAppUrl: 'https://script.google.com/macros/s/test/exec',
      secretToken: 'secret-123',
      machineName: 'PC-Kho-1',
    });

    const pingRes = await sheets.testConnection();
    assert.equal(pingRes.ok, true);
    assert.equal(pingRes.spreadsheetName, 'Haravan Upload Logs');

    // Simulate offline failure -> queued into pending file
    mock.setFailNext(true);
    const pushFail = await sheets.pushBatchRows({
      shopUrl: 'https://minhtriet-com-vn.myharavan.com/admin/settings/files',
      shopName: 'Minh Triết',
      cdnShopId: '1000033760',
      rows: [{ fileName: 'offline-1.jpg', url: 'https://cdn.hstatic.net/files/1000033760/file/offline-1.jpg', id: 1 }],
    });
    assert.equal(pushFail.ok, false);
    assert.equal(pushFail.queued, true);
    assert.equal(sheets.getStatus().pendingBatches, 1);

    // Network recovers -> flush queue succeeds
    const flushRes = await sheets.flushPendingQueue();
    assert.equal(flushRes.ok, true);
    assert.equal(flushRes.flushed, 1);
    assert.equal(flushRes.remaining, 0);
    assert.equal(mock.tabs.get('https://minhtriet-com-vn.myharavan.com').size, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('2-way Google Sheets sync pulls another PC uploads before launching browser and pushes new batches + run summary', async () => {
  const tmpDir = createTempWorkspace();
  try {
    const imgDir = path.join(tmpDir, 'imgs');
    fs.mkdirSync(imgDir, { recursive: true });
    fs.writeFileSync(path.join(imgDir, 'from-pc-a.jpg'), 'a');
    fs.writeFileSync(path.join(imgDir, 'new-1.jpg'), 'b');
    fs.writeFileSync(path.join(imgDir, 'new-2.jpg'), 'c');

    const shopA = 'https://minhtriet-com-vn.myharavan.com/admin/settings/files';
    const shopOrigin = 'https://minhtriet-com-vn.myharavan.com';
    const mock = createMockAppsScriptServer();
    // Pre-populate Google Sheet as if Machine A already uploaded from-pc-a.jpg
    mock.tabs.set(shopOrigin, new Map([
      ['from-pc-a.jpg', {
        fileName: 'from-pc-a.jpg',
        url: 'https://cdn.hstatic.net/files/1000033760/file/from-pc-a.jpg',
        id: 777,
        uploadedAt: '2026-11-30T01:00:00.000Z',
        relativePath: 'from-pc-a.jpg',
        cdnShopId: '1000033760',
      }],
    ]));

    const sheets = new GoogleSheetsSyncService({ cwd: tmpDir, fetchImpl: mock.fetchImpl });
    sheets.updateConfig({
      enabled: true,
      webAppUrl: 'https://script.google.com/macros/s/test/exec',
      secretToken: 'secret-123',
      machineName: 'PC-B',
      autoPullBeforeUpload: true,
      autoPushBatch: true,
    });

    const sitesStore = new HaravanSitesStore({ filePath: path.join(tmpDir, 'haravan-sites.json') });
    const historyPath = path.join(tmpDir, 'upload-history.json');
    const uploadedOnBrowser = [];
    let browserLaunchCount = 0;

    const service = new HaravanUploaderService({
      historyPath,
      profileDir: path.join(tmpDir, '.haravan-profile'),
      sitesStore,
      sheetsSync: sheets,
      batchDelayMs: 0,
      launchContext: async () => {
        browserLaunchCount++;
        return createFakeBrowserContext({
          shopOrigin,
          cdnShopId: '1000033760',
          uploadedFilesOut: uploadedOnBrowser,
        });
      },
    });

    // Run 1: pulls from-pc-a.jpg from Sheet, skips it, uploads only new-1.jpg & new-2.jpg, pushes both + run summary to Sheet
    await service.startUpload({ shopUrl: shopA, folderPath: imgDir, batchSize: 10, skipUploaded: true, headless: true });
    await service.activeUploadPromise;

    assert.equal(browserLaunchCount, 1);
    assert.deepEqual(uploadedOnBrowser.sort(), ['new-1.jpg', 'new-2.jpg']);
    assert.equal(service.getSnapshot().skippedCount, 1);
    assert.equal(service.getSnapshot().uploadedCount, 2);
    assert.equal(mock.tabs.get(shopOrigin).size, 3);
    assert.equal(mock.runSummaries.length, 1);
    assert.equal(mock.runSummaries[0].uploadedCount, 2);

    // Run 2 on a fresh machine (empty local history): pulls all 3 from Sheet -> completes WITHOUT launching Chrome!
    fs.rmSync(historyPath, { force: true });
    await service.startUpload({ shopUrl: shopA, folderPath: imgDir, batchSize: 10, skipUploaded: true, headless: true });
    await service.activeUploadPromise;

    assert.equal(browserLaunchCount, 1);
    assert.equal(service.getSnapshot().status, 'completed');
    assert.equal(service.getSnapshot().skippedCount, 3);
    assert.equal(Object.keys(loadUploadHistory(historyPath, shopA)).length, 3);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('HTTP middleware exposes Google Sheets config, test, push-local, pull, flush, and script endpoints', async () => {
  const tmpDir = createTempWorkspace();
  try {
    const mock = createMockAppsScriptServer();
    const historyPath = path.join(tmpDir, 'upload-history.json');
    const sitesStore = new HaravanSitesStore({ filePath: path.join(tmpDir, 'haravan-sites.json') });
    const sheetsSync = new GoogleSheetsSyncService({ cwd: tmpDir, fetchImpl: mock.fetchImpl });
    const service = new HaravanUploaderService({
      historyPath,
      profileDir: path.join(tmpDir, '.haravan-profile'),
      sitesStore,
      sheetsSync,
    });

    const shopA = 'https://minhtriet-com-vn.myharavan.com/admin/settings/files';
    // Seed 1 local file
    fs.writeFileSync(historyPath, JSON.stringify({
      version: 2,
      shops: {
        'https://minhtriet-com-vn.myharavan.com': {
          shopUrl: shopA,
          cdnShopId: '1000033760',
          cdnPrefix: 'https://cdn.hstatic.net/files/1000033760/file/',
          files: {
            'local-1.jpg': {
              uploadedAt: '2026-11-29T10:00:00.000Z',
              url: 'https://cdn.hstatic.net/files/1000033760/file/local-1.jpg',
              id: 101,
              relativePath: 'local-1.jpg',
            },
          },
        },
      },
      unassignedByCdnShopId: {},
    }));

    const middleware = createApiMiddleware(service, { sitesStore, sheetsSync });
    const server = http.createServer((req, res) => middleware(req, res, () => {
      res.statusCode = 404;
      res.end();
    }));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    try {
      const cfgRes = await fetch(`http://127.0.0.1:${port}/api/haravan/sheets/config`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enabled: true,
          webAppUrl: 'https://script.google.com/macros/s/test/exec',
          secretToken: 'secret-123',
        }),
      });
      assert.equal(cfgRes.status, 200);
      assert.equal((await cfgRes.json()).enabled, true);

      const pushRes = await fetch(`http://127.0.0.1:${port}/api/haravan/sheets/push-local`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: 'shop', shopUrl: shopA }),
      });
      const pushJson = await pushRes.json();
      assert.equal(pushRes.status, 200);
      assert.equal(pushJson.inserted, 1);

      // Add a remote row on Sheet from another machine and pull it via HTTP
      mock.tabs.get('https://minhtriet-com-vn.myharavan.com').set('remote-2.jpg', {
        fileName: 'remote-2.jpg',
        url: 'https://cdn.hstatic.net/files/1000033760/file/remote-2.jpg',
        id: 202,
        uploadedAt: '2026-11-30T02:00:00.000Z',
        relativePath: 'remote-2.jpg',
        cdnShopId: '1000033760',
      });

      const pullRes = await fetch(`http://127.0.0.1:${port}/api/haravan/sheets/pull`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: 'shop', shopUrl: shopA }),
      });
      const pullJson = await pullRes.json();
      assert.equal(pullRes.status, 200);
      assert.equal(pullJson.addedCount, 1);
      assert.equal(Object.keys(loadUploadHistory(historyPath, shopA)).length, 2);

      const scriptRes = await fetch(`http://127.0.0.1:${port}/api/haravan/sheets/script`);
      const scriptJson = await scriptRes.json();
      assert.equal(scriptRes.status, 200);
      assert.ok(scriptJson.code.includes('handlePull'));
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('pullHistoryIntoStore supports grouped incremental cursors and avoids O(N^2) / repeated disk reads on large pulls', async () => {
  const tmpDir = createTempWorkspace();
  try {
    const shopOrigin = 'https://minhtriet-com-vn.myharavan.com';
    const shopUrl = `${shopOrigin}/admin/settings/files`;
    const historyPath = path.join(tmpDir, 'upload-history.json');
    const sitesStore = new HaravanSitesStore({ filePath: path.join(tmpDir, 'haravan-sites.json') });

    let bindCalls = 0;
    const origBind = sitesStore.bindCdnShopId.bind(sitesStore);
    sitesStore.bindCdnShopId = (...args) => {
      bindCalls++;
      return origBind(...args);
    };

    const totalInitial = 3000;
    const initialRows = [];
    for (let i = 0; i < totalInitial; i++) {
      initialRows.push([
        `img-${i}.jpg`,
        `https://cdn.hstatic.net/files/1000033760/file/img-${i}.jpg`,
        1000 + i,
        '2026-11-30T01:00:00.000Z',
        `folder/img-${i}.jpg`,
      ]);
    }

    let lastPayload = null;
    const fetchImpl = async (_url, opts) => {
      const body = JSON.parse(opts.body || '{}');
      lastPayload = body;
      assert.equal(body.format, 'grouped');
      const cursor = body.cursors?.[shopOrigin];
      if (cursor && cursor.lastRow === totalInitial + 1 && cursor.sheetVersion === 'v1') {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            ok: true,
            scope: 'shop',
            format: 'grouped',
            count: 1,
            shops: [{
              shopOrigin,
              cdnShopId: '1000033760',
              sheetName: 'Minh Triết',
              lastRow: totalInitial + 2,
              sheetVersion: 'v1',
              incremental: true,
              rows: [[
                'img-new.jpg',
                'https://cdn.hstatic.net/files/1000033760/file/img-new.jpg',
                99999,
                '2026-12-01T01:00:00.000Z',
                'folder/img-new.jpg',
              ]],
            }],
            spreadsheetName: 'Logs',
            spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/mock/edit',
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          ok: true,
          scope: 'shop',
          format: 'grouped',
          count: initialRows.length,
          shops: [{
            shopOrigin,
            cdnShopId: '1000033760',
            sheetName: 'Minh Triết',
            lastRow: totalInitial + 1,
            sheetVersion: 'v1',
            incremental: false,
            rows: initialRows,
          }],
          spreadsheetName: 'Logs',
          spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/mock/edit',
        }),
      };
    };

    const sheets = new GoogleSheetsSyncService({ cwd: tmpDir, fetchImpl });
    sheets.updateConfig({
      enabled: true,
      webAppUrl: 'https://script.google.com/macros/s/test/exec',
    });

    // Full pull of 3,000 rows should be fast (< 500ms) and only call bindCdnShopId once
    const t0 = performance.now();
    const first = await sheets.pullHistoryIntoStore({ historyPath, sitesStore, shopUrl, scope: 'shop' });
    const elapsedMs = performance.now() - t0;

    assert.equal(first.fetchedCount, totalInitial);
    assert.equal(first.addedCount, totalInitial);
    assert.equal(first.incremental, false);
    assert.equal(bindCalls, 1);
    assert.ok(elapsedMs < 1000, `Expected 3000-row pull merge < 1000ms, got ${Math.round(elapsedMs)}ms`);
    assert.equal(sheets.getConfig().pullCursors[shopOrigin].lastRow, totalInitial + 1);

    // Second pull sends cursor and receives only the 1 incremental row (0 extra bindCdnShopId calls)
    const second = await sheets.pullHistoryIntoStore({ historyPath, sitesStore, shopUrl, scope: 'shop' });
    assert.equal(lastPayload.cursors[shopOrigin].lastRow, totalInitial + 1);
    assert.equal(second.incremental, true);
    assert.equal(second.fetchedCount, 1);
    assert.equal(second.addedCount, 1);
    assert.equal(bindCalls, 1);
    assert.equal(Object.keys(loadUploadHistory(historyPath, shopUrl)).length, totalInitial + 1);

    // Deleting local history resets cursor usage -> triggers full pull automatically
    fs.rmSync(historyPath, { force: true });
    const third = await sheets.pullHistoryIntoStore({ historyPath, sitesStore, shopUrl, scope: 'shop' });
    assert.equal(lastPayload.cursors[shopOrigin], undefined);
    assert.equal(third.incremental, false);
    assert.equal(third.addedCount, totalInitial);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
