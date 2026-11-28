import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApiMiddleware } from './apiMiddleware.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.resolve(__dirname, '..', 'public');
const port = Number.parseInt(process.env.PORT || '3179', 10);
const host = process.env.HOST || '127.0.0.1';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

const apiMiddleware = createApiMiddleware();

function serveStatic(req, res) {
  const parsed = new URL(req.url || '/', `http://${host}:${port}`);
  let relPath = decodeURIComponent(parsed.pathname);
  if (relPath === '/') relPath = '/index.html';

  const normalized = path.normalize(relPath).replace(/^(\.\.[/\\])+/, '');
  const filePath = path.join(publicDir, normalized);

  if (!filePath.startsWith(publicDir) || !fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    res.statusCode = 404;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.end('Not found');
    return;
  }

  const ext = path.extname(filePath).toLowerCase();
  res.statusCode = 200;
  res.setHeader('Content-Type', MIME_TYPES[ext] || 'application/octet-stream');
  res.setHeader('Cache-Control', 'no-cache');
  fs.createReadStream(filePath).pipe(res);
}

function openBrowser(url) {
  if (process.platform === 'win32') {
    spawn('cmd.exe', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref();
  } else if (process.platform === 'darwin') {
    spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
  } else {
    spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
  }
}

const server = http.createServer((req, res) => {
  apiMiddleware(req, res, () => serveStatic(req, res));
});

server.listen(port, host, () => {
  const url = `http://${host}:${port}`;
  console.log(`Haravan Image Uploader dang chay tai: ${url}`);
  if (process.env.HARAVAN_OPEN_BROWSER === '1') {
    openBrowser(url);
  }
});
