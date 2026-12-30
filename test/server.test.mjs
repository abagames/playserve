import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { createApp } from '../server.mjs';

const PORT = 43110;
const UI = `http://127.0.0.1:${PORT}`;
const RAW = `http://127.0.0.1:${PORT + 1}`;
let dir, outside, app;
const write = (p, s) => fs.writeFile(path.join(dir, p), s);
const read = (p) => fs.readFile(path.join(dir, p), 'utf8');
const get = async (p) => { const r = await fetch(UI + p); return { status: r.status, body: await r.json() }; };
const send = async (method, p, body, headers = {}) => {
  const r = await fetch(UI + p, { method, body: JSON.stringify(body), headers: { origin: UI, 'content-type': 'application/json', ...headers } });
  return { status: r.status, body: await r.json() };
};
// fetch() normalizes ../ and forbids Host, so use a bare request for those.
const bare = (port, p, headers = {}) => new Promise((ok, ng) => {
  http.get({ host: '127.0.0.1', port, path: p, headers }, (r) => { r.resume(); ok(r); }).on('error', ng);
});

test.before(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'playserve-'));
  outside = await fs.mkdtemp(path.join(os.tmpdir(), 'playserve-out-'));
  await fs.writeFile(path.join(outside, 'secret.txt'), 'secret');
  await fs.mkdir(path.join(dir, 'tmp'));
  await fs.mkdir(path.join(dir, 'game'));
  await write('a.js', 'one\n');
  await write('gone.js', 'bye\n');
  await write('game/index.html', '<p>hi</p>');
  await write('crlf.txt', '\uFEFFa\r\nb\r\n');
  await write('bin.dat', Buffer.from([0, 1, 2, 255]));
  await write('.gitignore', 'tmp/\n');
  await write('tmp/proto.js', 'v1\n');
  await fs.symlink(path.join(outside, 'secret.txt'), path.join(dir, 'link.txt'));
  const git = (...a) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a]);
  git('init', '-q'); git('add', '.'); git('commit', '-qm', 'x');
  app = await createApp({ root: dir, port: PORT, pollMs: 50 });
});
test.after(async () => {
  app?.close();
  await fs.rm(dir, { recursive: true });
  await fs.rm(outside, { recursive: true });
});

test('tree lists ignored files but hides .git and links leaving the root', async () => {
  const { body } = await get('/api/tree');
  assert.ok(body.files.includes('tmp/proto.js'));
  assert.ok(!body.files.some((f) => f.startsWith('.git/') || f === 'link.txt'));
});
test('save round-trips bytes and refuses a stale hash', async () => {
  const { body: f } = await get('/api/file?path=crlf.txt');
  assert.equal(f.text, '\uFEFFa\r\nb\r\n');
  assert.equal((await send('PUT', '/api/file?path=crlf.txt', { text: f.text + 'c\r\n', hash: f.hash })).status, 200);
  assert.equal(await read('crlf.txt'), '\uFEFFa\r\nb\r\nc\r\n');
  assert.equal((await send('PUT', '/api/file?path=crlf.txt', { text: 'x', hash: f.hash })).status, 409);
  assert.equal(await read('crlf.txt'), '\uFEFFa\r\nb\r\nc\r\n');
});
test('concurrent saves from the same version: exactly one wins', async () => {
  const { body: f } = await get('/api/file?path=game/index.html');
  const rs = await Promise.all(['1', '2', '3'].map((text) => send('PUT', '/api/file?path=game/index.html', { text, hash: f.hash })));
  assert.deepEqual(rs.map((r) => r.status).sort(), [200, 409, 409]);
});
test('binary is not editable', async () => {
  assert.equal((await get('/api/file?path=bin.dat')).body.text, null);
  assert.equal((await send('PUT', '/api/file?path=bin.dat', { text: 'x', hash: 'x' })).status, 415);
});
test('paths cannot escape the root or reach .git', async () => {
  for (const p of ['../x', '/etc/passwd', 'link.txt', '.git/config', '.GIT/config', 'game/../.git/config']) {
    const r = await get(`/api/file?path=${encodeURIComponent(p)}`);
    assert.ok([403, 404].includes(r.status), `${p}: ${r.status}`);
  }
  for (const p of ['/../../etc/passwd', '/%2e%2e/%2e%2e/etc/passwd', '/..%2f..%2fetc/passwd', '/link.txt', '/.git/config', '/%2egit/config']) {
    const r = await bare(PORT + 1, p);
    assert.ok([403, 404].includes(r.statusCode), `${p}: ${r.statusCode}`);
  }
});
test('API rejects other origins and hosts', async () => {
  const { body: f } = await get('/api/file?path=a.js');
  const put = (h) => send('PUT', '/api/file?path=a.js', { text: 'pwned', hash: f.hash }, h);
  assert.equal((await put({ origin: RAW })).status, 403);
  assert.equal((await put({ origin: 'null' })).status, 403);
  assert.equal((await put({ 'content-type': 'text/plain' })).status, 415);
  assert.equal((await bare(PORT, '/api/tree', { 'sec-fetch-site': 'same-site' })).statusCode, 403);
  assert.equal((await bare(PORT, '/api/tree', { host: `evil.example:${PORT}` })).statusCode, 403);
  assert.equal((await bare(PORT + 1, '/a.js', { host: `evil.example:${PORT + 1}` })).statusCode, 403);
  assert.equal(await read('a.js'), 'one\n');
});
test('preview serves index, redirects, ranges, and is read only', async () => {
  assert.equal((await bare(PORT + 1, '/game')).headers.location, '/game/');
  assert.equal((await bare(PORT + 1, '//game')).headers.location, '/game/');
  assert.match((await fetch(`${RAW}/game/`)).headers.get('content-type'), /text\/html/);
  const r = await fetch(`${RAW}/a.js`, { headers: { range: 'bytes=1-2' } });
  assert.equal(r.status, 206);
  assert.equal(await r.text(), 'ne');
  assert.equal((await fetch(`${RAW}/a.js`, { method: 'PUT', body: 'x' })).status, 405);
  assert.equal((await fetch(`${RAW}/a.js`)).headers.get('content-disposition'), null);
  assert.equal((await fetch(`${RAW}/a.js?download`)).headers.get('content-disposition'), `attachment; filename="a.js"; filename*=UTF-8''a.js`);
});
test('events and HEAD diff', async () => {
  const ac = new AbortController();
  const es = await fetch(`${UI}/api/events`, { signal: ac.signal });
  const reader = es.body.getReader();
  let seen = '';
  const waitFor = async (s) => {
    while (!seen.includes(s)) {
      const { value, done } = await reader.read();
      assert.ok(!done);
      seen += Buffer.from(value).toString();
    }
  };
  await write('tmp/proto.js', 'v2\n');
  await waitFor('tmp/proto.js');
  await fs.rm(path.join(dir, 'gone.js'));
  await waitFor('gone.js');
  await write('a.js', 'two\n');
  await waitFor('a.js');
  const { body: t } = await get('/api/tree');
  assert.deepEqual(Object.fromEntries(['a.js', 'gone.js', 'tmp/proto.js'].map((p) => [p, t.status[p]])), { 'a.js': 'M', 'gone.js': 'D', 'tmp/proto.js': undefined });
  assert.equal((await get('/api/base?path=gone.js')).body.text, 'bye\n');
  assert.equal((await get('/api/base?path=tmp/proto.js')).body.exists, false);
  await reader.cancel();
  ac.abort();
});
test('a returning page is told what changed while nobody was connected', async () => {
  /** The first event of a new connection. */
  const first = async (query) => {
    const ac = new AbortController();
    const reader = (await fetch(`${UI}/api/events${query}`, { signal: ac.signal })).body.getReader();
    let seen = '';
    while (!/data: .*\n\n/.test(seen)) seen += Buffer.from((await reader.read()).value).toString();
    ac.abort();
    return JSON.parse(/data: (.*)\n\n/.exec(seen)[1]);
  };
  const { rev } = (await get('/api/tree')).body;
  await new Promise((ok) => { setTimeout(ok, 300); }); // polling has stopped
  await write('late.js', '1');
  await new Promise((ok) => { setTimeout(ok, 300); });
  assert.ok(!(await get('/api/tree')).body.files.includes('late.js'), 'still scanning');
  const found = await first(`?since=${rev}`); // by the scan that the connection starts
  assert.deepEqual(found, { changed: ['late.js'], rev: rev + 1 });
  assert.deepEqual(await first(`?since=${rev}`), found); // remembered for a page that comes later
  assert.equal((await first('?since=1')).changed, null); // from before a restart: anything may have changed
  await fs.rm(path.join(dir, 'late.js'));
});
test('search finds text in ignored files', async () => {
  const { body } = await get('/api/search?q=V2');
  assert.deepEqual(body.hits, [{ path: 'tmp/proto.js', line: 1, text: 'v2' }]);
});
test('works outside a git repository', async () => {
  const plain = await createApp({ root: outside, port: PORT + 10 });
  try {
    const t = await (await fetch(`http://127.0.0.1:${PORT + 10}/api/tree`)).json();
    assert.deepEqual([t.files, t.status], [['secret.txt'], null]);
  } finally { plain.close(); }
});
