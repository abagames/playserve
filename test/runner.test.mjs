import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createApp } from '../server.mjs';

const PORT = 43150;
const DEV = 43155;
const UI = `http://127.0.0.1:${PORT}`;
let dir, app;
const api = async (method, name, params = {}, body, headers = {}) => {
  const r = await fetch(`${UI}/api/${name}?${new URLSearchParams(params)}`, {
    method, ...(body && { body: JSON.stringify(body), headers: { origin: UI, 'content-type': 'application/json', ...headers } }),
  });
  return { status: r.status, body: await r.json() };
};
const start = (name, d = '') => api('POST', 'run', {}, { dir: d, name });
const idOf = (name, d = '') => JSON.stringify([d, name]);
const find = async (name, d) => (await api('GET', 'runs')).body.find((r) => r.id === idOf(name, d));
const log = async (name) => (await api('GET', 'output', { id: idOf(name) })).body;
async function until(fn, ms = 10000) {
  for (const end = Date.now() + ms; Date.now() < end;) {
    const v = await fn();
    if (v) return v;
    await new Promise((ok) => { setTimeout(ok, 30); });
  }
  throw new Error(`timed out: ${fn}`);
}
const ended = (name) => until(async () => { const r = await find(name); return !['running', 'stopping'].includes(r.state) && r; });
const up = (port) => fetch(`http://127.0.0.1:${port}/`).then(() => true, () => false);

const SERVER = `
import http from 'node:http';
const port = Number(process.argv[2]);
if (process.argv[3] === 'x') process.on('SIGTERM', () => {});
http.createServer((q, s) => s.end('dev page')).listen(port, '127.0.0.1', () => {
  console.log('  Local:   \\x1b[36mhttp://localhost:\\x1b[1m' + port + '\\x1b[22m/base/\\x1b[39m');
  console.log('  again http://localhost:' + port + '/x.js:1:2, self http://localhost:${PORT}/');
});`;

test.before(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'playserve-run-'));
  await fs.mkdir(path.join(dir, 'game/src'), { recursive: true });
  await fs.mkdir(path.join(dir, 'broken'));
  await fs.writeFile(path.join(dir, 'dev.mjs'), SERVER);
  await fs.writeFile(path.join(dir, 'big.mjs'), "for (let i = 0; i < 60000; i++) console.log('line ' + i + ' \u3042');");
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({
    scripts: {
      ok: 'node -e "console.log(process.cwd()); console.error(1)"', bad: 'exit 3', big: 'node big.mjs',
      dev: `node dev.mjs ${DEV}`, page: `node dev.mjs ${DEV + 2} --open /dev.html`, stubborn: `node dev.mjs ${DEV + 1} x`, '--version': 'echo no',
    },
  }));
  await fs.writeFile(path.join(dir, 'game/package.json'), '{"scripts":{"build":"pwd"}}');
  await fs.writeFile(path.join(dir, 'game/src/package.json'), '{"type":"module"}');
  await fs.writeFile(path.join(dir, 'broken/package.json'), '{');
  app = await createApp({ root: dir, port: PORT, pollMs: 50 });
});
test.after(async () => {
  await app?.close();
  await fs.rm(dir, { recursive: true });
});

test('lists scripts of the nearest package.json that has any', async () => {
  const names = async (p) => { const { body } = await api('GET', 'scripts', { path: p }); return [body.dir, ...body.scripts.map((s) => s.name)]; };
  assert.deepEqual(await names('game/src/a.js'), ['game', 'build']);
  assert.deepEqual(await names('a.js'), ['', 'ok', 'bad', 'big', 'dev', 'page', 'stubborn']);
  assert.match((await api('GET', 'scripts', { path: 'broken/a.js' })).body.error, /JSON/);
});
test('runs a script in its directory and reports how it ended', async () => {
  await Promise.all([start('ok'), start('bad'), start('build', 'game')]);
  assert.equal((await ended('ok')).state, 'ok');
  const bad = await ended('bad');
  assert.deepEqual([bad.state, bad.code], ['failed', 3]);
  assert.ok((await log('ok')).text.includes(`${await fs.realpath(dir)}\n`));
  await until(async () => (await api('GET', 'output', { id: idOf('build', 'game') })).body.text.includes(`${path.sep}game\n`));
});
test('runs nothing but known scripts, for the UI only', async () => {
  for (const [name, d] of [['nope'], ['--version'], ['toString'], ['ok', '..'], ['ok', '/']]) {
    assert.equal((await start(name, d)).status, 404, `${name} ${d}`);
  }
  const before = (await api('GET', 'output', { id: idOf('ok') })).body.epoch;
  for (const origin of [`http://localhost:${DEV}`, `http://127.0.0.1:${PORT + 1}`, 'null']) {
    assert.equal((await api('POST', 'run', {}, { dir: '', name: 'ok' }, { origin })).status, 403);
  }
  assert.equal((await log('ok')).epoch, before);
});
test('finds the dev server address, and stopping ends the whole process tree', async () => {
  await start('dev');
  assert.deepEqual((await until(async () => { const r = await find('dev'); return r.urls.length && r; })).urls, [`http://localhost:${DEV}/base/`]);
  assert.ok(!(await log('dev')).text.includes('\x1b'));
  assert.equal((await start('dev')).status, 409);
  assert.ok(await up(DEV));
  await api('POST', 'stop', {}, { id: idOf('dev') });
  const r = await ended('dev');
  assert.deepEqual([r.state, r.urls], ['stopped', []]);
  assert.equal(await up(DEV), false);
});
test('the page a script asks to open is the one offered', async () => {
  await start('page');
  assert.deepEqual((await until(async () => { const r = await find('page'); return r.urls.length && r; })).urls, [`http://localhost:${DEV + 2}/dev.html`]);
  await api('POST', 'stop', {}, { id: idOf('page') });
  await ended('page');
});
test('a script ignoring SIGTERM is killed', async () => {
  await start('stubborn');
  await until(() => up(DEV + 1));
  await api('POST', 'stop', {}, { id: idOf('stubborn') });
  assert.equal((await ended('stubborn')).state, 'stopped');
  await until(async () => !(await up(DEV + 1)));
});
test('long output keeps its tail and can be read incrementally', async () => {
  await start('big');
  await ended('big');
  const all = await log('big');
  assert.ok(all.from > 0 && all.text.length <= 500_000);
  assert.match(all.text, /^line \d+ \u3042\n/);
  assert.match(all.text, /line 59999 \u3042\n/);
  const rest = (await api('GET', 'output', { id: idOf('big'), epoch: all.epoch, from: all.end - 5 })).body;
  assert.equal(rest.text, all.text.slice(-5));
  await api('POST', 'clear', {}, { id: idOf('big') });
  assert.equal(await find('big'), undefined);
});
test('terminating playserve ends its scripts', async () => {
  const cli = spawn(process.execPath, [fileURLToPath(new URL('../server.mjs', import.meta.url)), dir, '-p', String(PORT + 10)], { stdio: 'ignore' });
  try {
    const ui = `http://127.0.0.1:${PORT + 10}`;
    await until(() => up(PORT + 10));
    await fetch(`${ui}/api/run`, { method: 'POST', body: JSON.stringify({ dir: '', name: 'dev' }), headers: { origin: ui, 'content-type': 'application/json' } });
    await until(() => up(DEV));
    const exit = new Promise((ok) => { cli.on('exit', ok); });
    cli.kill('SIGINT');
    assert.equal(await exit, 0);
    assert.equal(await up(DEV), false);
  } finally { cli.kill('SIGKILL'); }
});
