// Drives the built UI (public/app.js) in a real browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { createApp } from '../server.mjs';

const PORT = 43130;
const DEV = 43135;
let dir, app, browser, page, errors;
const file = (p) => path.join(dir, p);
const read = (p) => fs.readFile(file(p), 'utf8');
const editor = () => page.locator('#edit .cm-content');
const notice = () => page.locator('#notice');
const button = (name) => page.getByRole('button', { name, exact: true });
const until = (fn, arg) => page.waitForFunction(fn, arg);
const editorHas = (s) => until((t) => document.querySelector('#edit .cm-content')?.textContent === t, s);
const clean = () => until(() => document.querySelector('#save').disabled && !document.title.startsWith('●'));

async function openFile(name) {
  await page.goto(`http://localhost:${PORT}/#${name}`);
  await editor().waitFor();
}
/** Replace the whole text, leaving the file with unsaved edits. */
async function edit(text) {
  await editor().click();
  await page.keyboard.press('Control+a');
  await page.keyboard.type(text);
  await until(() => !document.querySelector('#save').disabled);
}

test.before(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'playserve-ui-'));
  await fs.mkdir(file('game'));
  await fs.writeFile(file('game/main.js'), '// game');
  await fs.writeFile(file('game/index.html'), 'static page');
  await fs.writeFile(file('game/README.md'), '# About');
  await fs.writeFile(file('game/dev.mjs'), `import http from 'node:http';
    http.createServer((q, s) => { s.setHeader('content-type', 'text/html'); s.end('dev page'); })
      .listen(${DEV}, '127.0.0.1', () => console.log('Local: http://localhost:${DEV}/'));`);
  await fs.writeFile(file('game/package.json'), JSON.stringify({ scripts: { dev: 'node dev.mjs', fail: 'echo oops; exit 2' } }));
  app = await createApp({ root: dir, port: PORT, pollMs: 50 });
  browser = await chromium.launch();
});
test.after(async () => {
  await browser?.close();
  await app?.close();
  await fs.rm(dir, { recursive: true });
});
test.beforeEach(async () => {
  await fs.writeFile(file('a.txt'), 'one');
  page = await browser.newPage();
  page.setDefaultTimeout(10000);
  errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
});
test.afterEach(async () => {
  await page.close();
  assert.deepEqual(errors, []);
});

test('title shows the app name when no file is selected', async () => {
  await page.goto(`http://localhost:${PORT}/`);
  await until(() => document.title.includes(' - '));
  assert.equal(await page.title(), `playserve - ${path.basename(dir)}`);
});
test('edits are marked unsaved until Ctrl+S writes them', async () => {
  await openFile('a.txt');
  await edit('mine');
  assert.match(await page.title(), /^●/);
  assert.equal(await read('a.txt'), 'one');
  await page.keyboard.press('Control+s');
  await clean();
  assert.equal(await read('a.txt'), 'mine');
  assert.equal(await notice().isVisible(), false);
});
test('an unedited file follows changes on disk', async () => {
  await openFile('a.txt');
  await fs.writeFile(file('a.txt'), 'theirs');
  await editorHas('theirs');
  assert.equal(await notice().isVisible(), false);
});
test('a hidden page disconnects, and catches up when it is shown again', async () => {
  const setHidden = (on) => page.evaluate((v) => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: v });
    document.dispatchEvent(new Event('visibilitychange'));
  }, on);
  let connections = 0;
  let closed = 0;
  const isEvents = (r) => r.url().includes('/api/events');
  page.on('request', (r) => { if (isEvents(r)) connections++; });
  page.on('requestfailed', (r) => { if (isEvents(r)) closed++; });
  await page.clock.install();
  await page.goto(`http://localhost:${PORT}/#game/index.html`);
  await frameShows('static page');
  // A short look elsewhere changes nothing.
  await setHidden(true);
  await page.clock.runFor(5000);
  await setHidden(false);
  await page.clock.runFor(20000);
  assert.deepEqual([connections, closed], [1, 0]);

  await setHidden(true);
  const gone = page.waitForEvent('requestfailed', isEvents);
  await page.clock.runFor(11000);
  await gone;
  await fs.writeFile(file('game/main.js'), '// changed');
  await new Promise((ok) => { setTimeout(ok, 300); });
  assert.equal(await page.locator('#reload').textContent(), 'Reload');
  await setHidden(false);
  await page.locator('#reload').getByText('Reload (updated)').waitFor();
  assert.equal(connections, 2);
  assert.equal(await page.locator('#conn').isVisible(), false);
});
test('a conflict keeps both versions until the user overwrites', async () => {
  await openFile('a.txt');
  await edit('mine');
  await fs.writeFile(file('a.txt'), 'theirs');
  await notice().getByText('changed on disk').waitFor();
  await editorHas('mine');
  // An ordinary save must not win over the other version.
  const refused = page.waitForResponse((r) => r.request().method() === 'PUT');
  await button('Save').click();
  assert.equal((await refused).status(), 409);
  assert.equal(await read('a.txt'), 'theirs');
  await button('Overwrite with my version').click();
  await clean();
  await notice().waitFor({ state: 'hidden' });
  assert.equal(await read('a.txt'), 'mine');
});
test('a conflict can be resolved by discarding the edits', async () => {
  await openFile('a.txt');
  await edit('mine');
  await fs.writeFile(file('a.txt'), 'theirs');
  await button('Discard edits and reload').click();
  await editorHas('theirs');
  await clean();
  await notice().waitFor({ state: 'hidden' });
  assert.equal(await read('a.txt'), 'theirs');
});
test('unsaved edits survive deletion of the file', async () => {
  await openFile('a.txt');
  await edit('mine');
  await fs.rm(file('a.txt'));
  await notice().getByText('deleted while you were editing').waitFor();
  await editorHas('mine');
});

test('an address or a link can name a folder and pass a query to its page', async () => {
  const at = (hash) => until((h) => location.hash === h, hash);
  await page.goto(`http://localhost:${PORT}/#q/?event=hard`);
  await page.locator('main').getByText('does not exist').waitFor();
  // The folder is opened once it appears.
  await fs.mkdir(file('q'));
  await fs.writeFile(file('q/index.html'), '<script>document.write("query=" + location.search + ";")</script>');
  await fs.writeFile(file('q/main.js'), '// q');
  await fs.writeFile(file('q/notes.md'), '[hard](./?event=hard) [easy](index.html?event=easy)');
  await frameShows('query=?event=hard;');
  await at('#q/index.html?event=hard');

  // Looking at the code keeps the page as it was opened.
  await page.locator('#tree [data-key="q/main.js"]').click();
  await editor().waitFor();
  await page.getByRole('tab', { name: 'Preview' }).click();
  await frameShows('query=?event=hard;');

  await page.locator('#tree [data-key="q/notes.md"]').click();
  await page.getByRole('link', { name: 'easy' }).click();
  await frameShows('query=?event=easy;');
  await page.locator('#tree [data-key="q/notes.md"]').click();
  await page.getByRole('link', { name: 'hard' }).click();
  await frameShows('query=?event=hard;');

  // Only the query differs; Back must return past a folder's address.
  await page.evaluate(() => { location.hash = '#q/?event=`x y`'; });
  await frameShows('query=?event=%60x%20y%60;');
  // The preview frame adds history entries of its own, so this may take several steps.
  await page.evaluate(async () => {
    for (let i = 0; i < 10 && location.hash !== '#q/notes.md'; i++) {
      history.back();
      await new Promise((ok) => { setTimeout(ok, 200); });
    }
  });
  await at('#q/notes.md');
  await page.locator('#doc a').first().waitFor();
  await fs.rm(file('q'), { recursive: true });
});

const consolePanel = () => page.locator('#console');
const frameShows = (text) => page.frameLocator('#frame').getByText(text).waitFor();
test('a dev server started from the UI becomes the preview until it stops', async () => {
  await page.goto(`http://localhost:${PORT}/#game/index.html`);
  await frameShows('static page');
  assert.equal(await consolePanel().isVisible(), false);
  await button('Run dev').click();
  await frameShows('dev page');
  await page.locator('#log').getByText(`http://localhost:${DEV}/`).waitFor();
  assert.equal(await page.locator('#auto').isDisabled(), true);

  // A document is shown itself; going back to code returns to the server.
  await page.locator('#tree [data-key="game/README.md"]').click();
  await page.locator('#doc h1').getByText('About').waitFor();
  await page.locator('#tree [data-key="game/main.js"]').click();
  await page.getByRole('tab', { name: 'Preview' }).click();
  await frameShows('dev page');
  await page.locator('#source').selectOption({ label: 'Files' });
  await frameShows('static page');
  await page.locator('#source').selectOption({ index: 1 });
  await frameShows('dev page');

  await button('Close console').click();
  assert.equal(await consolePanel().isVisible(), false);
  await frameShows('dev page');
  await button('Stop dev').click();
  await frameShows('static page');
  assert.equal(await page.locator('#source').isVisible(), false);
});
test('the console opens, closes, and marks failures; output survives a reload', async () => {
  await openFile('game/main.js');
  await button('Run fail').click();
  await page.locator('#log').getByText('exited with code 2').waitFor();
  await page.locator('#toggle').getByText('✗2').waitFor();
  await page.locator('#toggle').click();
  assert.equal(await consolePanel().isVisible(), false);
  await page.reload();
  await page.locator('#toggle').getByText('✗2').waitFor();
  assert.equal(await consolePanel().isVisible(), false);
  await page.locator('#scripts .name', { hasText: 'fail' }).click();
  await page.locator('#log').getByText('oops', { exact: false }).first().waitFor();
  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });
  await button('Clear').click();
  await page.locator('#runs button', { hasText: 'fail' }).waitFor({ state: 'detached' });
});

test('output appears even if the start is announced after the request returns', async () => {
  await page.addInitScript(() => {
    const add = EventSource.prototype.addEventListener;
    EventSource.prototype.addEventListener = function (type, fn) { add.call(this, type, (e) => setTimeout(fn, 500, e)); };
  });
  await openFile('game/main.js');
  await button('Run fail').click();
  await page.locator('#log').getByText('exited with code 2').waitFor();
  await page.locator('#toggle').getByText('✗2').waitFor();
});
test('the preview waits until the browser can reach the dev server', async () => {
  // Under WSL a new port takes about a second to become reachable from Windows.
  let from = 0;
  await page.route(`http://localhost:${DEV}/**`, (route) => {
    from ||= Date.now() + 1000;
    return Date.now() < from ? route.abort('connectionrefused') : route.continue();
  });
  await page.goto(`http://localhost:${PORT}/#game/index.html`);
  await button('Run dev').click();
  await frameShows('dev page');
  await button('Stop dev').click();
  await frameShows('static page');
});

test('the console works with an ad blocker, and says so when output cannot be loaded', async () => {
  await page.route(/\/log\?id=/, (route) => route.abort('blockedbyclient')); // a rule in EasyPrivacy
  await openFile('game/main.js');
  await button('Run fail').click();
  await page.locator('#log').getByText('exited with code 2').waitFor();
  await page.route('**/api/output?*', (route) => route.abort('blockedbyclient'));
  await button('Run fail').click();
  await page.locator('#log').getByText('Could not load the output').waitFor();
});
