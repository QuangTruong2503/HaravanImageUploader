import { defaultFolderOrganizer } from './folderOrganizer.mjs';
import { defaultGoogleSheetsSync } from './googleSheetsSync.mjs';
import { openLocalFolder, pickLocalFolder } from './haravanFolderPicker.mjs';
import { defaultHaravanSitesStore } from './haravanSitesStore.mjs';
import { defaultHaravanUploader } from './haravanUploader.mjs';
import { exportFoldersToExcelBuffer, parseRenameExcelBuffer } from './organizerExcel.mjs';

function sendJson(res, statusCode, payload) {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(payload));
}

function readJsonBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let body = '';
    let bytes = 0;
    req.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > limit) {
        reject(new Error('Request body quá lớn.'));
        req.destroy();
        return;
      }
      body += chunk.toString('utf8');
    });
    req.on('end', () => {
      if (!body.trim()) return resolve({});
      try {
        resolve(JSON.parse(body));
      } catch {
        reject(new Error('Dữ liệu JSON không hợp lệ.'));
      }
    });
    req.on('error', reject);
  });
}

function attachSseStream(req, res, emitter) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });

  const sendEvent = (snapshot) => {
    res.write(`data: ${JSON.stringify(snapshot)}\n\n`);
  };

  sendEvent(emitter.getSnapshot());
  emitter.on('state', sendEvent);

  const heartbeat = setInterval(() => {
    res.write(': heartbeat\n\n');
  }, 20000);

  req.on('close', () => {
    clearInterval(heartbeat);
    emitter.off('state', sendEvent);
  });
}

export function createApiMiddleware(
  service = defaultHaravanUploader,
  {
    sitesStore = defaultHaravanSitesStore,
    sheetsSync = defaultGoogleSheetsSync,
    pickFolder = pickLocalFolder,
    organizer = defaultFolderOrganizer,
    openFolder = openLocalFolder,
  } = {},
) {
  if (typeof service?.setSitesStore === 'function') {
    service.setSitesStore(sitesStore);
  }
  if (typeof service?.setSheetsSync === 'function') {
    service.setSheetsSync(sheetsSync);
  }

  return async function apiMiddleware(req, res, next) {
    const rawUrl = req.url || '';
    const parsedUrl = new URL(rawUrl, 'http://localhost');
    const pathname = parsedUrl.pathname;

    const isHaravanApi = pathname.startsWith('/api/haravan/');
    const isOrganizerApi = pathname.startsWith('/api/organizer/');

    if (!isHaravanApi && !isOrganizerApi) {
      return next?.();
    }

    try {
      // ---------- Haravan Uploader API ----------
      if (isHaravanApi) {
        if (req.method === 'GET' && pathname === '/api/haravan/sites') {
          return sendJson(res, 200, {
            ok: true,
            sites: sitesStore.list(),
            historySummary: service.getHistorySummary?.() || null,
          });
        }

        if (req.method === 'POST' && pathname === '/api/haravan/sites') {
          const body = await readJsonBody(req);
          const result = sitesStore.create({
            name: body.name,
            url: body.url,
            isDefault: body.isDefault ?? body.is_default,
            cdnShopId: body.cdnShopId ?? body.cdn_shop_id,
          });
          let claimedCount = 0;
          if (result.site?.cdn_shop_id && typeof service.bindShopCdnId === 'function') {
            const bindRes = service.bindShopCdnId(result.site.url, result.site.cdn_shop_id);
            claimedCount = bindRes?.claimedCount || 0;
          }
          return sendJson(res, 201, {
            ok: true,
            ...result,
            claimedCount,
            historySummary: service.getHistorySummary?.() || null,
          });
        }

        if (pathname.startsWith('/api/haravan/sites/')) {
          const rest = pathname.slice('/api/haravan/sites/'.length);
          if (req.method === 'POST' && rest.endsWith('/bind-cdn')) {
            const siteId = decodeURIComponent(rest.slice(0, -'/bind-cdn'.length));
            const body = await readJsonBody(req);
            const result = sitesStore.update(siteId, {
              cdnShopId: body.cdnShopId ?? body.cdn_shop_id,
            });
            const bindRes = result.site?.cdn_shop_id && typeof service.bindShopCdnId === 'function'
              ? service.bindShopCdnId(result.site.url, result.site.cdn_shop_id)
              : { claimedCount: 0 };
            return sendJson(res, 200, {
              ok: true,
              ...result,
              claimedCount: bindRes?.claimedCount || 0,
              historySummary: service.getHistorySummary?.() || null,
            });
          }

          const siteId = decodeURIComponent(rest);
          if (req.method === 'PUT') {
            const body = await readJsonBody(req);
            const result = sitesStore.update(siteId, {
              name: body.name,
              url: body.url,
              isDefault: body.isDefault ?? body.is_default,
              cdnShopId: body.cdnShopId !== undefined || body.cdn_shop_id !== undefined
                ? (body.cdnShopId ?? body.cdn_shop_id)
                : undefined,
            });
            let claimedCount = 0;
            if (result.site?.cdn_shop_id && typeof service.bindShopCdnId === 'function') {
              const bindRes = service.bindShopCdnId(result.site.url, result.site.cdn_shop_id);
              claimedCount = bindRes?.claimedCount || 0;
            }
            return sendJson(res, 200, {
              ok: true,
              ...result,
              claimedCount,
              historySummary: service.getHistorySummary?.() || null,
            });
          }
          if (req.method === 'DELETE') {
            const result = sitesStore.remove(siteId);
            return sendJson(res, 200, {
              ok: true,
              ...result,
              historySummary: service.getHistorySummary?.() || null,
            });
          }
        }

        if (req.method === 'POST' && pathname === '/api/haravan/pick-folder') {
          const body = await readJsonBody(req);
          const result = await pickFolder(body.initialPath || '', { title: body.title });
          return sendJson(res, 200, { ok: true, ...result });
        }

        if (req.method === 'POST' && pathname === '/api/haravan/open-login') {
          const body = await readJsonBody(req);
          const result = await service.openLoginWindow(body.shopUrl);
          return sendJson(res, 200, { ok: true, ...result });
        }

        if (req.method === 'POST' && pathname === '/api/haravan/scan') {
          const body = await readJsonBody(req);
          const result = service.scanFolder(body.folderPath, {
            skipUploaded: body.skipUploaded !== false,
            shopUrl: body.shopUrl || null,
          });
          return sendJson(res, 200, { ok: true, ...result });
        }

        if (req.method === 'POST' && pathname === '/api/haravan/upload/start') {
          const body = await readJsonBody(req);
          const snapshot = await service.startUpload({
            shopUrl: body.shopUrl,
            folderPath: body.folderPath,
            batchSize: body.batchSize,
            skipUploaded: body.skipUploaded,
            headless: body.headless,
            retryFailedOnly: body.retryFailedOnly,
            autoRetry: body.autoRetry,
          });
          return sendJson(res, 202, { ok: true, state: snapshot });
        }

        if (req.method === 'POST' && pathname === '/api/haravan/upload/stop') {
          const result = service.stopUpload();
          return sendJson(res, 200, { ok: true, ...result, state: service.getSnapshot() });
        }

        if (req.method === 'GET' && pathname === '/api/haravan/upload/status') {
          return sendJson(res, 200, { ok: true, state: service.getSnapshot() });
        }

        if (req.method === 'GET' && pathname === '/api/haravan/upload/stream') {
          attachSseStream(req, res, service);
          return;
        }

        if (req.method === 'GET' && pathname === '/api/haravan/upload/export') {
          const format = parsedUrl.searchParams.get('format') || 'json';
          const shopUrl = parsedUrl.searchParams.get('shopUrl') || null;
          const scope = parsedUrl.searchParams.get('scope') || (shopUrl ? 'shop' : 'all');
          const exported = service.exportHistory(format, { shopUrl, scope });
          res.statusCode = 200;
          res.setHeader('Content-Type', exported.contentType);
          res.setHeader('Content-Disposition', `attachment; filename="${exported.fileName}"`);
          res.setHeader('Cache-Control', 'no-store');
          res.end(exported.body);
          return;
        }

        // ---------- Google Sheets 2-Way Sync API ----------
        if (req.method === 'GET' && pathname === '/api/haravan/sheets/status') {
          return sendJson(res, 200, { ok: true, ...sheetsSync.getStatus() });
        }

        if (req.method === 'PUT' && pathname === '/api/haravan/sheets/config') {
          const body = await readJsonBody(req);
          sheetsSync.updateConfig({
            enabled: body.enabled,
            webAppUrl: body.webAppUrl,
            secretToken: body.secretToken,
            machineName: body.machineName,
            autoPushBatch: body.autoPushBatch,
            autoPullBeforeUpload: body.autoPullBeforeUpload,
            pushFailedRows: body.pushFailedRows,
          });
          service.emitState?.();
          return sendJson(res, 200, { ok: true, ...sheetsSync.getStatus() });
        }

        if (req.method === 'POST' && pathname === '/api/haravan/sheets/test') {
          const body = await readJsonBody(req);
          const result = await sheetsSync.testConnection({
            webAppUrl: body.webAppUrl,
            secretToken: body.secretToken,
          });
          return sendJson(res, 200, { ...result, status: sheetsSync.getStatus() });
        }

        if (req.method === 'POST' && pathname === '/api/haravan/sheets/pull') {
          const body = await readJsonBody(req);
          const site = body.shopUrl ? sitesStore.findByShopUrl?.(body.shopUrl) : null;
          const result = await sheetsSync.pullHistoryIntoStore({
            historyPath: service.historyPath,
            sitesStore,
            shopUrl: body.shopUrl || null,
            shopName: body.shopName || site?.name || '',
            cdnShopId: body.cdnShopId || site?.cdn_shop_id || '',
            scope: body.scope || (body.shopUrl ? 'shop' : 'all'),
          });
          service.emitState?.();
          return sendJson(res, 200, {
            ...result,
            sites: sitesStore.list(),
            historySummary: service.getHistorySummary?.() || null,
            sheetsStatus: sheetsSync.getStatus(),
          });
        }

        if (req.method === 'POST' && pathname === '/api/haravan/sheets/push-local') {
          const body = await readJsonBody(req);
          const site = body.shopUrl ? sitesStore.findByShopUrl?.(body.shopUrl) : null;
          const result = await sheetsSync.pushLocalHistoryToSheet({
            historyPath: service.historyPath,
            sitesStore,
            shopUrl: body.shopUrl || null,
            shopName: body.shopName || site?.name || '',
            scope: body.scope || (body.shopUrl ? 'shop' : 'all'),
            chunkSize: body.chunkSize,
          });
          service.emitState?.();
          return sendJson(res, 200, {
            ...result,
            sheetsStatus: sheetsSync.getStatus(),
          });
        }

        if (req.method === 'POST' && pathname === '/api/haravan/sheets/flush') {
          const result = await sheetsSync.flushPendingQueue();
          service.emitState?.();
          return sendJson(res, 200, {
            ...result,
            sheetsStatus: sheetsSync.getStatus(),
          });
        }

        if (req.method === 'GET' && pathname === '/api/haravan/sheets/script') {
          const code = sheetsSync.getAppsScriptSource();
          return sendJson(res, 200, { ok: true, code });
        }
      }

      // ---------- Folder Organizer & Excel Rename API ----------
      if (isOrganizerApi) {
        if (req.method === 'POST' && pathname === '/api/organizer/scan') {
          const body = await readJsonBody(req);
          const result = organizer.scan(body.sourceDir, {
            includeExtraFormats: body.includeExtraFormats,
            recursiveInSubfolder: body.recursiveInSubfolder,
            maxPerGroup: body.maxPerGroup,
            groupPrefix: body.groupPrefix,
            alwaysWrapGroup: body.alwaysWrapGroup,
            sortBy: body.sortBy,
            autoResolveDuplicates: body.autoResolveDuplicates,
          });
          return sendJson(res, 200, { ok: true, ...result });
        }

        if (req.method === 'POST' && pathname === '/api/organizer/plan') {
          const body = await readJsonBody(req);
          const result = organizer.getCurrentPlan({
            maxPerGroup: body.maxPerGroup,
            groupPrefix: body.groupPrefix,
            alwaysWrapGroup: body.alwaysWrapGroup,
            sortBy: body.sortBy,
            autoResolveDuplicates: body.autoResolveDuplicates,
          });
          return sendJson(res, 200, { ok: true, ...result });
        }

        if (req.method === 'POST' && pathname === '/api/organizer/folders/update') {
          const body = await readJsonBody(req, 5 * 1024 * 1024);
          const result = organizer.updateFolders(body.updates || [], body.options || {});
          return sendJson(res, 200, { ok: true, ...result });
        }

        if (req.method === 'POST' && pathname === '/api/organizer/folders/sanitize') {
          const body = await readJsonBody(req);
          const result = organizer.sanitizeInvalidNames(body.options || {});
          return sendJson(res, 200, { ok: true, ...result });
        }

        if (req.method === 'POST' && pathname === '/api/organizer/folders/reset') {
          const body = await readJsonBody(req);
          const result = organizer.resetRenames(body.options || {});
          return sendJson(res, 200, { ok: true, ...result });
        }

        if (req.method === 'POST' && pathname === '/api/organizer/excel/export') {
          const body = await readJsonBody(req);
          const data = organizer.getDataForExcelExport(body.options || {});
          const exported = await exportFoldersToExcelBuffer(data);
          res.statusCode = 200;
          res.setHeader('Content-Type', exported.contentType);
          res.setHeader('Content-Disposition', `attachment; filename="${exported.fileName}"`);
          res.setHeader('Cache-Control', 'no-store');
          res.end(exported.buffer);
          return;
        }

        if (req.method === 'POST' && pathname === '/api/organizer/excel/import') {
          const body = await readJsonBody(req, 15 * 1024 * 1024);
          if (!body.contentBase64 || typeof body.contentBase64 !== 'string') {
            throw new Error('Thiếu dữ liệu file Excel cần nhập.');
          }
          const buffer = Buffer.from(body.contentBase64, 'base64');
          const parsed = await parseRenameExcelBuffer(buffer, body.fileName || 'import.xlsx');
          const result = organizer.applyExcelImport(parsed.rows, body.options || {});
          return sendJson(res, 200, {
            ok: true,
            sheetName: parsed.sheetName,
            ...result,
          });
        }

        if (req.method === 'POST' && pathname === '/api/organizer/start') {
          const body = await readJsonBody(req, 5 * 1024 * 1024);
          const snapshot = await organizer.startJob({
            outputDir: body.outputDir,
            mode: body.mode,
            flattenImages: body.flattenImages,
            conflictMode: body.conflictMode,
            maxPerGroup: body.maxPerGroup,
            groupPrefix: body.groupPrefix,
            alwaysWrapGroup: body.alwaysWrapGroup,
            sortBy: body.sortBy,
            autoResolveDuplicates: body.autoResolveDuplicates,
            folderOverrides: body.folderOverrides,
          });
          return sendJson(res, 202, { ok: true, state: snapshot });
        }

        if (req.method === 'POST' && pathname === '/api/organizer/stop') {
          const result = organizer.stopJob();
          return sendJson(res, 200, { ok: true, ...result, state: organizer.getSnapshot() });
        }

        if (req.method === 'GET' && pathname === '/api/organizer/status') {
          return sendJson(res, 200, { ok: true, state: organizer.getSnapshot() });
        }

        if (req.method === 'GET' && pathname === '/api/organizer/stream') {
          attachSseStream(req, res, organizer);
          return;
        }

        if (req.method === 'POST' && pathname === '/api/organizer/open-folder') {
          const body = await readJsonBody(req);
          const result = openFolder(body.folderPath);
          return sendJson(res, 200, { ok: true, ...result });
        }

        if (req.method === 'GET' && pathname === '/api/organizer/export') {
          const format = parsedUrl.searchParams.get('format') || 'csv';
          const exported = organizer.exportReport(format);
          res.statusCode = 200;
          res.setHeader('Content-Type', exported.contentType);
          res.setHeader('Content-Disposition', `attachment; filename="${exported.fileName}"`);
          res.setHeader('Cache-Control', 'no-store');
          res.end(exported.body);
          return;
        }
      }

      return sendJson(res, 404, { ok: false, error: 'Endpoint không tồn tại.' });
    } catch (err) {
      const statusCode = err?.code === 'NEED_LOGIN' ? 401 : 400;
      return sendJson(res, statusCode, {
        ok: false,
        errorCode: err?.code || null,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };
}
