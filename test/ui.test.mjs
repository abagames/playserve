// Drives the built UI (public/app.js) in a real browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { createApp } from '../server.mjs';

const PORT = 43130;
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
  app = await createApp({ root: dir, port: PORT, pollMs: 50 });
  browser = await chromium.launch();
});
test.after(async () => {
  await browser?.close();
  app?.close();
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
