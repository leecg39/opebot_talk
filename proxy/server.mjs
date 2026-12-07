#!/usr/bin/env node
// Same-origin local dev & verification proxy for 오픈봇 Talk (/talk -> static, everything else -> peers-bridge hub).
// Keeps Origin & Host aligned so peers-bridge's same-origin CSRF guard passes without modifying the hub.

import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TALK_DIR = path.resolve(__dirname, '../talk');
const PORT = Number(process.env.TALK_PROXY_PORT || 7915);
const HOST = process.env.TALK_PROXY_HOST || '127.0.0.1';
const HUB_URL = new URL(process.env.HUB_URL || 'http://127.0.0.1:7911');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function serveStatic(req, res, pathname) {
  if (pathname === '/talk') {
    res.writeHead(302, { Location: '/talk/', 'Referrer-Policy': 'no-referrer' });
    res.end();
    return;
  }
  const rel = pathname.slice('/talk/'.length) || 'index.html';
  const safePath = path.resolve(TALK_DIR, rel);
  if (!safePath.startsWith(TALK_DIR + path.sep) && safePath !== TALK_DIR) {
    res.writeHead(403, { 'Content-Type': 'text/plain' });
    res.end('Forbidden');
    return;
  }
  let target = safePath;
  if (fs.existsSync(target) && fs.statSync(target).isDirectory()) {
    target = path.join(target, 'index.html');
  }
  if (!fs.existsSync(target)) {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
    return;
  }
  const ext = path.extname(target).toLowerCase();
  res.writeHead(200, {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  fs.createReadStream(target).pipe(res);
}

function proxyToHub(req, res) {
  const client = HUB_URL.protocol === 'https:' ? https : http;
  const headers = { ...req.headers };
  // Align Host and Origin to upstream hub so same-origin check passes cleanly.
  headers.host = HUB_URL.host;
  if (headers.origin) {
    headers.origin = HUB_URL.origin;
  }
  if (headers.referer) {
    try {
      const ref = new URL(headers.referer);
      headers.referer = HUB_URL.origin + ref.pathname + ref.search;
    } catch {}
  }

  const upstream = client.request(
    {
      protocol: HUB_URL.protocol,
      hostname: HUB_URL.hostname,
      port: HUB_URL.port || (HUB_URL.protocol === 'https:' ? 443 : 80),
      method: req.method,
      path: req.url,
      headers,
    },
    (upRes) => {
      const outHeaders = { ...upRes.headers };
      // Ensure SSE streams flush immediately without buffering.
      if (String(outHeaders['content-type'] || '').includes('text/event-stream')) {
        outHeaders['cache-control'] = 'no-cache, no-transform';
        outHeaders['x-accel-buffering'] = 'no';
      }
      res.writeHead(upRes.statusCode || 502, outHeaders);
      upRes.pipe(res);
    },
  );

  upstream.on('error', (err) => {
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'bad_gateway', message: err.message }));
    } else {
      res.end();
    }
  });

  res.on('close', () => {
    if (!res.writableEnded) upstream.destroy();
  });

  req.pipe(upstream);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  if (url.pathname === '/') {
    res.writeHead(302, { Location: '/talk/', 'Referrer-Policy': 'no-referrer' });
    res.end();
    return;
  }
  if (url.pathname === '/talk' || url.pathname.startsWith('/talk/')) {
    serveStatic(req, res, url.pathname);
    return;
  }
  proxyToHub(req, res);
});

server.listen(PORT, HOST, () => {
  console.log(`[openbot-talk proxy] http://${HOST}:${PORT}/talk/ -> hub ${HUB_URL.origin}`);
});
