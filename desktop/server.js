// Local server bundled inside the macOS app. Same routes as run_server.py, so
// index.html is shared unchanged, but no Python install is needed.
const fs = require('fs');
const http = require('http');
const path = require('path');
const { WebSocketServer, WebSocket } = require('ws');

// Keep in step with DEFAULT_GEMINI_MODEL in run_server.py.
const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';
const DEEPGRAM_LISTEN_URL = 'wss://api.deepgram.com/v1/listen';
const DEEPGRAM_OPTIONS = { smart_format: 'true', interim_results: 'true', punctuate: 'true' };
const DEEPGRAM_PARAMS = ['model', 'language', 'encoding', 'sample_rate', 'channels', 'endpointing', 'utterance_end_ms'];
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MIME_TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' };

function readEnvFile(envPath) {
  const values = {};
  let text = '';
  try { text = fs.readFileSync(envPath, 'utf8'); } catch { return values; }
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^\s*(?:export\s+)?([A-Z_]+)\s*=\s*(.*?)\s*$/);
    if (match) values[match[1]] = match[2].replace(/^(["'])(.*)\1$/, '$2');
  }
  return values;
}

function startServer({ root, envPath }) {
  // Read on each request, so edited keys apply without a restart.
  const setting = (name) => {
    const value = (readEnvFile(envPath)[name] || '').trim();
    return value.toLowerCase().startsWith('your_') ? '' : value;
  };
  let origin = '';

  const sendJson = (response, status, body) => {
    response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    response.end(JSON.stringify(body));
  };

  async function geminiGenerate(request, response) {
    const apiKey = setting('GEMINI_API_KEY');
    if (!apiKey) return sendJson(response, 503, { error: 'GEMINI_API_KEY is not configured.' });
    const chunks = [];
    let size = 0;
    for await (const chunk of request) {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) return sendJson(response, 413, { error: 'Request body is too large.' });
      chunks.push(chunk);
    }
    const body = Buffer.concat(chunks).toString('utf8');
    try { JSON.parse(body); } catch { return sendJson(response, 400, { error: 'Request body must be valid JSON.' }); }
    const model = setting('GEMINI_MODEL') || DEFAULT_GEMINI_MODEL;
    try {
      const upstream = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
        body,
      });
      const text = await upstream.text();
      response.writeHead(upstream.status, { 'Content-Type': upstream.headers.get('content-type') || 'application/json' });
      response.end(text);
    } catch (error) {
      console.error('[Ghost] Gemini proxy request failed:', error.message);
      sendJson(response, 502, { error: 'Gemini request failed.' });
    }
  }

  function serveFile(pathname, response) {
    const relative = pathname === '/' ? 'index.html' : pathname.slice(1);
    const target = path.resolve(root, relative);
    const allowed = target === path.join(root, 'index.html') || target.startsWith(path.join(root, 'assets') + path.sep);
    if (!allowed) { response.writeHead(404); return response.end('Not found'); }
    fs.readFile(target, (error, data) => {
      if (error) { response.writeHead(404); return response.end('Not found'); }
      response.writeHead(200, { 'Content-Type': MIME_TYPES[path.extname(target)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
      response.end(data);
    });
  }

  // Refuse other sites and DNS-rebound hosts: this server can spend the user's API credit.
  const isTrusted = (request) => `http://${request.headers.host}` === origin
    && (!request.headers.origin || request.headers.origin === origin);

  const server = http.createServer((request, response) => {
    if (!isTrusted(request)) { response.writeHead(403); return response.end('Forbidden'); }
    let pathname;
    try { pathname = decodeURIComponent(new URL(request.url, origin).pathname); } catch { response.writeHead(400); return response.end(); }
    if (request.method === 'GET' && pathname === '/api/status') {
      return sendJson(response, 200, {
        geminiConfigured: Boolean(setting('GEMINI_API_KEY')),
        deepgramConfigured: Boolean(setting('DEEPGRAM_API_KEY')),
      });
    }
    if (request.method === 'POST' && pathname === '/api/gemini') {
      return geminiGenerate(request, response).catch(() => response.destroy());
    }
    if (request.method === 'GET') return serveFile(pathname, response);
    response.writeHead(405);
    response.end();
  });

  const clients = new WebSocketServer({ noServer: true });
  server.on('upgrade', (request, socket, head) => {
    const url = new URL(request.url, origin);
    const apiKey = setting('DEEPGRAM_API_KEY');
    if (!isTrusted(request) || url.pathname !== '/api/deepgram' || !apiKey) return socket.destroy();
    const params = new URLSearchParams(DEEPGRAM_OPTIONS);
    for (const name of DEEPGRAM_PARAMS) if (url.searchParams.get(name)) params.set(name, url.searchParams.get(name));
    clients.handleUpgrade(request, socket, head, (client) => {
      const upstream = new WebSocket(`${DEEPGRAM_LISTEN_URL}?${params}`, { headers: { Authorization: `Token ${apiKey}` } });
      const pending = []; // audio recorded before Deepgram accepts the connection
      upstream.on('open', () => { for (const [data, binary] of pending.splice(0)) upstream.send(data, { binary }); });
      client.on('message', (data, binary) => {
        if (upstream.readyState === WebSocket.OPEN) upstream.send(data, { binary });
        else if (upstream.readyState === WebSocket.CONNECTING) pending.push([data, binary]);
      });
      upstream.on('message', (data, binary) => { if (client.readyState === WebSocket.OPEN) client.send(data, { binary }); });
      upstream.on('error', (error) => {
        console.error('[Ghost] Deepgram proxy stream failed:', error.message);
        client.close(1011, 'Deepgram upstream unavailable');
      });
      upstream.on('close', () => client.close());
      client.on('close', () => upstream.close());
      client.on('error', () => upstream.close());
    });
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      origin = `http://127.0.0.1:${server.address().port}`;
      resolve({ origin, close: () => server.close() });
    });
  });
}

module.exports = { startServer };
