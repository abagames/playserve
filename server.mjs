#!/usr/bin/env node
// playserve: local live server with file tree, preview, minimal editor and diff.
// Two origins: the UI + edit API on PORT, the raw files (games) on PORT+1,
// so code running in a previewed page cannot call the edit API.
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { createRunner } from './runner.mjs';

const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public');
const SKIP_DIRS = new Set(['.git', 'node_modules']);
const MAX_TEXT = 2 * 1024 * 1024;
const MAX_FILES = 20000;
const MAX_HITS = 500;
const CALM_AFTER = 30; // without a change for this many poll intervals,
const CALM_REST = 3; // rest this many of them between polls

const MIME = {
  html: 'text/html; charset=utf-8', htm: 'text/html; charset=utf-8',
  js: 'text/javascript; charset=utf-8', mjs: 'text/javascript; charset=utf-8',
  cjs: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8',
  json: 'application/json; charset=utf-8', map: 'application/json; charset=utf-8',
  md: 'text/plain; charset=utf-8', txt: 'text/plain; charset=utf-8', csv: 'text/csv; charset=utf-8',
  xml: 'application/xml', svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg',
  jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', ico: 'image/x-icon',
  mp3: 'audio/mpeg', ogg: 'audio/ogg', wav: 'audio/wav', m4a: 'audio/mp4', flac: 'audio/flac',
  mp4: 'video/mp4', webm: 'video/webm', wasm: 'application/wasm', woff: 'font/woff',
  woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf', pdf: 'application/pdf',
};
const mime = (p) => MIME[path.extname(p).slice(1).toLowerCase()] ?? 'application/octet-stream';

class HttpError extends Error {
  constructor(status, message, extra = {}) { super(message); this.status = status; this.extra = extra; }
}

const inside = (root, p) => p === root || p.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const sigOf = (st) => `${st.size}:${st.mtimeMs}:${st.ctimeMs}`;

/** Decode strictly as UTF-8; null means "not editable text". Keeps BOM and line endings. */
function decode(buf) {
  if (buf.length > MAX_TEXT || buf.includes(0)) return null;
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buf); } catch { return null; }
}

/**
 * Sync fs calls cost a fraction of the promise versions over thousands of small files;
 * awaiting this between them keeps the event loop responsive.
 */
function breather(budgetMs = 8) {
  let since = performance.now();
  return async () => {
    if (performance.now() - since < budgetMs) return;
    await new Promise((ok) => { setImmediate(ok); });
    since = performance.now();
  };
}

export async function createApp({ root, port = 4100, pollMs = 1000 }) {
  root = await fsp.realpath(root);
  if (!(await fsp.stat(root)).isDirectory()) throw new Error(`Not a directory: ${root}`);

  // ---- path safety -------------------------------------------------------
  async function resolvePath(rel) {
    if (typeof rel !== 'string' || !rel || rel.includes('\0')) throw new HttpError(400, 'bad path');
    const abs = path.resolve(root, rel);
    if (!inside(root, abs)) throw new HttpError(403, 'outside root');
    let real;
    try { real = await fsp.realpath(abs); } catch { throw new HttpError(404, 'not found'); }
    if (!inside(root, real)) throw new HttpError(403, 'outside root');
    for (const p of [abs, real]) {
      if (path.relative(root, p).split(path.sep).some((s) => s.toLowerCase() === '.git')) {
        throw new HttpError(403, '.git is not accessible');
      }
    }
    return real;
  }
  async function readRegular(rel) {
    const abs = await resolvePath(rel);
    const st = await fsp.stat(abs);
    if (!st.isFile()) throw new HttpError(404, 'not a file');
    return { st, buf: st.size > MAX_TEXT ? null : await fsp.readFile(abs) };
  }

  // ---- scan (polling: also works on /mnt/c, where inotify does not) --------
  let files = new Map(); // path -> {size, sig}
  let truncated = false;
  async function scan() {
    const found = new Map();
    const breathe = breather();
    let over = false;
    async function walk(dir, prefix) {
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        if (found.size >= MAX_FILES) { over = true; return; }
        const rel = prefix + e.name;
        const abs = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (!SKIP_DIRS.has(e.name)) await walk(abs, rel + '/');
          continue;
        }
        try {
          if (e.isSymbolicLink() && !inside(root, fs.realpathSync(abs))) continue;
          const st = fs.statSync(abs);
          if (st.isFile()) found.set(rel, { size: st.size, sig: sigOf(st) });
        } catch { /* vanished or dangling */ }
        await breathe();
      }
    }
    await walk(root, '');
    truncated = over;
    return found;
  }

  // ---- git (read only) ----------------------------------------------------
  const git = (...args) => new Promise((resolve) => {
    execFile('git', ['-C', root, ...args], {
      encoding: 'buffer', maxBuffer: 64 * 1024 * 1024, timeout: 15000,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' }, // never contend with the agent's git
    }, (err, stdout) => resolve(err ? null : stdout));
  });
  async function gitStatus() {
    const prefixBuf = await git('rev-parse', '--show-prefix');
    if (prefixBuf === null) return null;
    const prefix = prefixBuf.toString().replace(/\n$/, '');
    const buf = await git('status', '--porcelain', '-z', '-uall', '--no-renames', '--', '.');
    if (buf === null) return null;
    const out = {};
    for (const line of buf.toString().split('\0')) {
      if (line.length < 4) continue;
      const code = line.slice(0, 2);
      const p = line.slice(3);
      if (!p.startsWith(prefix)) continue;
      out[p.slice(prefix.length)] = code === '??' || code.includes('A') ? 'A' : code.includes('D') ? 'D' : 'M';
    }
    return out;
  }
  const headId = async () => (await git('rev-parse', 'HEAD'))?.toString() ?? '';

  // ---- change events --------------------------------------------------------
  const clients = new Set();
  let timer = null; // the next scheduled poll
  let watching = false;
  let polling = null;
  let lastHead = '';
  let activeAt = 0; // when something last changed, or someone started to look
  // Changes are numbered so that a returning page can ask what it missed; keeps growing across restarts.
  let rev = Date.now();
  let oldest = rev; // changes up to this one are no longer known individually
  const changedAt = new Map(); // path -> rev of its last change
  function broadcast(msg, event = 'message') {
    for (const res of clients) res.write(`event: ${event}\ndata: ${JSON.stringify(msg)}\n\n`);
  }
  async function pollOnce() {
    const next = await scan();
    const changed = [];
    for (const [p, f] of next) if (files.get(p)?.sig !== f.sig) changed.push(p);
    for (const p of files.keys()) if (!next.has(p)) changed.push(p);
    files = next;
    // Commits change the HEAD diff without touching any working file.
    const head = await headId();
    const headMoved = head !== lastHead;
    lastHead = head;
    if (!changed.length && !headMoved) return;
    activeAt = performance.now();
    rev++;
    for (const p of changed) changedAt.set(p, rev);
    if (changedAt.size > 2 * MAX_FILES) { changedAt.clear(); oldest = rev; }
    broadcast({ changed, rev });
  }
  const poll = () => (polling ??= pollOnce().catch((e) => console.error(e)).finally(() => { polling = null; }));
  /** Polls until nobody is connected. */
  async function watch() {
    timer = null;
    watching = clients.size > 0;
    if (!watching) return;
    const start = performance.now();
    await poll();
    const end = performance.now();
    // Slow down while nothing happens. Also rest at least 4x as long as the poll took,
    // so huge trees or a busy machine slow it down.
    const calm = end - activeAt > CALM_AFTER * pollMs;
    timer = setTimeout(watch, Math.max(calm ? CALM_REST * pollMs : pollMs, 4 * (end - start)));
  }
  /** Adds a page that knows the changes up to `since`. */
  function connect(res, since) {
    if (!(since >= oldest && since <= rev)) res.write(`data: ${JSON.stringify({ changed: null, rev })}\n\n`);
    else if (since < rev) {
      const changed = [...changedAt].filter(([, r]) => r > since).map(([p]) => p);
      res.write(`data: ${JSON.stringify({ changed, rev })}\n\n`);
    }
    clients.add(res);
    res.on('close', () => clients.delete(res));
    activeAt = performance.now();
    // The first one to look after a pause gets a fresh scan at once.
    if (!watching) watch();
    else if (timer && clients.size === 1) { clearTimeout(timer); watch(); }
  }

  // ---- package.json scripts --------------------------------------------------
  const runner = createRunner({ emit: (event, data) => broadcast(data, event), ownPorts: [port, port + 1] });
  const LOCKS = {
    'pnpm-lock.yaml': 'pnpm', 'yarn.lock': 'yarn', 'bun.lock': 'bun', 'bun.lockb': 'bun', 'package-lock.json': 'npm',
  };
  const parentOf = (dir) => dir.slice(0, Math.max(0, dir.lastIndexOf('/')));
  /** Runnable scripts of one directory, or null without a package.json. Throws on broken JSON. */
  async function scriptsIn(dir) {
    let buf;
    try { ({ buf } = await readRegular(dir ? `${dir}/package.json` : 'package.json')); } catch (e) {
      if (e instanceof HttpError) return null;
      throw e;
    }
    const scripts = JSON.parse(buf?.toString('utf8').replace(/^\uFEFF/, '') ?? 'null')?.scripts;
    // A leading "-" would reach the package manager as an option.
    return new Map(Object.entries(scripts ?? {}).filter(([k, v]) => typeof v === 'string' && k && !k.startsWith('-')));
  }
  /** Scripts of the nearest package.json above a file that has any. */
  async function scriptsFor(file) {
    for (let dir = parentOf(file ?? ''); ; dir = parentOf(dir)) {
      let found;
      try { found = await scriptsIn(dir); } catch { return { dir, scripts: [], error: 'package.json is not valid JSON' }; }
      if (found?.size) return { dir, scripts: [...found].map(([name, command]) => ({ name, command })) };
      if (!dir) return { dir, scripts: [] };
    }
  }
  function managerFor(dir) {
    for (; ; dir = parentOf(dir)) {
      for (const [lock, manager] of Object.entries(LOCKS)) if (fs.existsSync(path.join(root, dir, lock))) return manager;
      if (!dir) return 'npm';
    }
  }
  async function run({ dir, name }) {
    if (process.platform === 'win32') throw new HttpError(501, 'running scripts is not supported on Windows; use WSL');
    if (typeof dir !== 'string' || typeof name !== 'string') throw new HttpError(400, 'bad body');
    let scripts;
    try { scripts = await scriptsIn(dir); } catch { throw new HttpError(422, 'package.json is not valid JSON'); }
    if (!scripts?.has(name)) throw new HttpError(404, 'no such script');
    const cwd = dir ? await resolvePath(dir) : root;
    const started = runner.start({ dir, name, command: scripts.get(name), cwd, manager: managerFor(dir) });
    if (!started) throw new HttpError(409, 'already running');
    return started;
  }
  const known = (ok) => { if (!ok) throw new HttpError(404, 'no such run'); return ok; };

  // ---- API --------------------------------------------------------------------
  const writing = new Map(); // serialize saves per file so check-then-write is not interleaved
  async function save(rel, { text, hash }) {
    if (typeof text !== 'string' || typeof hash !== 'string') throw new HttpError(400, 'bad body');
    const abs = await resolvePath(rel);
    const run = (writing.get(abs) ?? Promise.resolve()).catch(() => {}).then(async () => {
      const { buf } = await readRegular(rel);
      if (buf === null || decode(buf) === null) throw new HttpError(415, 'not editable text');
      if (sha(buf) !== hash) throw new HttpError(409, 'changed on disk');
      const out = Buffer.from(text, 'utf8');
      if (out.length > MAX_TEXT) throw new HttpError(413, 'too large');
      await fsp.writeFile(abs, out);
      return { hash: sha(out) };
    });
    writing.set(abs, run);
    try { return await run; } finally { if (writing.get(abs) === run) writing.delete(abs); }
  }
  async function base(rel) {
    const abs = path.resolve(root, rel || '');
    if (!rel || !inside(root, abs)) throw new HttpError(403, 'outside root');
    const buf = await git('show', `HEAD:./${path.relative(root, abs).split(path.sep).join('/')}`);
    return buf ? { exists: true, text: decode(buf) } : { exists: false, text: '' };
  }
  async function search(q) {
    if (!q) return { hits: [], more: false };
    const needle = q.toLowerCase();
    const hits = [];
    const breathe = breather();
    for (const p of [...files.keys()].sort()) {
      if (!(files.get(p)?.size <= MAX_TEXT)) continue;
      await breathe();
      let text;
      try { text = decode(fs.readFileSync(path.join(root, p))); } catch { continue; }
      if (text === null || !text.toLowerCase().includes(needle)) continue;
      const lines = text.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const at = lines[i].toLowerCase().indexOf(needle);
        if (at < 0) continue;
        if (hits.length >= MAX_HITS) return { hits, more: true };
        hits.push({ path: p, line: i + 1, text: lines[i].slice(Math.max(0, at - 40), at + 160).trim() });
      }
    }
    return { hits, more: false };
  }
  async function readBody(req) {
    const chunks = [];
    let n = 0;
    for await (const c of req) {
      n += c.length;
      if (n > MAX_TEXT * 4) throw new HttpError(413, 'too large');
      chunks.push(c);
    }
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) ?? {}; } catch { throw new HttpError(400, 'bad json'); }
  }

  const hostsFor = (p) => new Set([`127.0.0.1:${p}`, `localhost:${p}`]);

  async function api(req, res, url) {
    // The preview is a different origin but the same *site*, hence 'same-origin' exactly.
    const site = req.headers['sec-fetch-site'];
    if (site && site !== 'same-origin') throw new HttpError(403, 'cross-origin');
    if (req.method !== 'GET') {
      if (req.headers.origin !== `http://${req.headers.host}`) throw new HttpError(403, 'bad origin');
      if (!/^application\/json\b/.test(req.headers['content-type'] ?? '')) throw new HttpError(415, 'json only');
    }
    const p = url.searchParams.get('path');
    switch (`${req.method} ${url.pathname}`) {
      case 'GET /api/tree': {
        const known = rev; // before waiting for git: a change meanwhile must still be reported
        const status = await gitStatus(); // null outside a git repository
        return { root, name: path.basename(root), previewPort: port + 1, rev: known, truncated, files: [...files.keys()], status };
      }
      case 'GET /api/file': {
        const { st, buf } = await readRegular(p);
        const text = buf && decode(buf);
        return text === null ? { text: null, size: st.size } : { text, hash: sha(buf), size: st.size };
      }
      case 'PUT /api/file': {
        const r = await save(p, await readBody(req));
        poll();
        return r;
      }
      case 'GET /api/base': return base(p);
      case 'GET /api/search': return search(url.searchParams.get('q'));
      case 'GET /api/scripts': return scriptsFor(p);
      case 'GET /api/runs': return runner.list();
      case 'GET /api/output': { // not "log?id=": ad blockers' lists (EasyPrivacy) block that
        const q = url.searchParams;
        return known(runner.log(q.get('id'), Number(q.get('epoch')), Number(q.get('from'))));
      }
      case 'POST /api/run': return run(await readBody(req));
      case 'POST /api/stop': return { ok: known(runner.stop((await readBody(req)).id)) };
      case 'POST /api/clear': return { ok: known(runner.clear((await readBody(req)).id)) };
      case 'GET /api/events':
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
        res.write('retry: 1000\n\n');
        connect(res, Number(url.searchParams.get('since') ?? NaN));
        return undefined;
      default: throw new HttpError(404, 'no such api');
    }
  }

  function sendJson(res, status, obj) {
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
    });
    res.end(JSON.stringify(obj));
  }
  function guard(hosts, handler) {
    return async (req, res) => {
      try {
        if (!hosts.has(req.headers.host)) throw new HttpError(403, 'bad host'); // DNS rebinding
        // Concatenate: a request target of "//x/y" must stay a path, not become a host.
        await handler(req, res, new URL(`http://${req.headers.host}${req.url}`));
      } catch (e) {
        const status = e.status ?? (e.code === 'ERR_INVALID_URL' ? 400 : 500);
        if (status === 500) console.error(e);
        if (res.headersSent) { res.destroy(); return; }
        sendJson(res, status, { error: e.message });
      }
    };
  }

  const rawOrigins = `http://127.0.0.1:${port + 1} http://localhost:${port + 1}`;
  const LOCAL = 'http://localhost:* http://127.0.0.1:* https://localhost:* https://127.0.0.1:*';
  const csp = [
    "default-src 'none'", "script-src 'self'", "style-src 'self' 'unsafe-inline'",
    // Other local ports: the UI checks that a development server is reachable before showing it.
    `connect-src 'self' ${LOCAL}`,
    'img-src * data:', `media-src ${rawOrigins}`,
    // Development servers started from the UI may listen on any port.
    `frame-src ${LOCAL}`,
    "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'",
  ].join('; ');
  const ui = http.createServer(guard(hostsFor(port), async (req, res, url) => {
    if (url.pathname.startsWith('/api/')) {
      const out = await api(req, res, url);
      if (out !== undefined) sendJson(res, 200, out);
      return;
    }
    const name = { '/': 'index.html', '/app.js': 'app.js', '/style.css': 'style.css' }[url.pathname];
    if (!name || req.method !== 'GET') throw new HttpError(404, 'not found');
    const buf = await fsp.readFile(path.join(PUBLIC, name));
    res.writeHead(200, {
      'content-type': mime(name), 'content-security-policy': csp, 'cache-control': 'no-store',
      'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
    });
    res.end(buf);
  }));

  const raw = http.createServer(guard(hostsFor(port + 1), async (req, res, url) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'read only');
    let rel;
    try { rel = decodeURIComponent(url.pathname).replace(/^\/+/, ''); } catch { throw new HttpError(400, 'bad path'); }
    let abs = await resolvePath(rel || '.');
    let st = await fsp.stat(abs);
    if (st.isDirectory()) {
      if (!url.pathname.endsWith('/')) {
        const to = '/' + rel.split('/').map(encodeURIComponent).join('/') + '/' + url.search;
        res.writeHead(302, { location: to }).end();
        return;
      }
      abs = await resolvePath(path.join(rel || '.', 'index.html'));
      st = await fsp.stat(abs);
    }
    if (!st.isFile()) throw new HttpError(404, 'not a file');
    const headers = { 'content-type': mime(abs), 'cache-control': 'no-store', 'accept-ranges': 'bytes' };
    if (url.searchParams.has('download')) {
      // The UI's Download link: cross-origin, so the <a download> attribute would be ignored.
      const name = path.basename(abs);
      const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, '_');
      headers['content-disposition'] = `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())}`;
    }
    let start = 0;
    let end = st.size - 1;
    let status = 200;
    const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '');
    if (m && (m[1] || m[2])) {
      if (m[1]) { start = +m[1]; if (m[2]) end = Math.min(end, +m[2]); } else start = Math.max(0, st.size - +m[2]);
      if (start > end) { res.writeHead(416, { 'content-range': `bytes */${st.size}` }).end(); return; }
      status = 206;
      headers['content-range'] = `bytes ${start}-${end}/${st.size}`;
    }
    headers['content-length'] = end - start + 1;
    res.writeHead(status, headers);
    if (req.method === 'HEAD' || st.size === 0) { res.end(); return; }
    const stream = fs.createReadStream(abs, { start, end });
    stream.on('error', () => res.destroy());
    res.on('close', () => stream.destroy());
    stream.pipe(res);
  }));

  files = await scan();
  lastHead = await headId();
  const listen = (s, p) => new Promise((ok, ng) => { s.once('error', ng); s.listen(p, '127.0.0.1', ok); });
  await listen(ui, port);
  try { await listen(raw, port + 1); } catch (e) { ui.close(); throw e; }
  return {
    url: `http://localhost:${port}/`, root,
    /** Resolves when the scripts it started have ended. */
    close() {
      clearTimeout(timer);
      for (const s of [ui, raw]) { s.close(); s.closeAllConnections(); }
      return runner.close();
    },
    killNow: runner.killNow,
  };
}

if (process.argv[1] && await fsp.realpath(process.argv[1]).catch(() => '') === fileURLToPath(import.meta.url)) {
  try {
    const { values, positionals } = parseArgs({
      allowPositionals: true,
      options: { port: { type: 'string', short: 'p', default: '4100' }, help: { type: 'boolean', short: 'h' } },
    });
    const port = Number(values.port);
    if (values.help) {
      console.log('usage: playserve [dir] [--port 4100]   (also uses port+1 for previews)');
    } else if (!Number.isInteger(port) || port < 1 || port > 65534) {
      throw new Error(`invalid port: ${values.port}`);
    } else {
      const app = await createApp({ root: positionals[0] ?? '.', port });
      // Scripts have their own process groups, so Ctrl+C in the terminal does not reach them.
      let closing = false;
      for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
        process.on(signal, () => {
          if (closing) process.exit(1);
          closing = true;
          app.close().finally(() => process.exit(0));
        });
      }
      process.on('exit', app.killNow);
      console.log(`playserve  ${app.root}\n  UI       ${app.url}\n  preview  http://localhost:${port + 1}/`);
    }
  } catch (e) {
    console.error(e.code === 'EADDRINUSE' ? `port ${e.port} is already in use; try --port` : e.message);
    process.exit(1);
  }
}
