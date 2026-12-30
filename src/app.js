import { basicSetup } from 'codemirror';
import { EditorState, EditorSelection } from '@codemirror/state';
import { EditorView, keymap } from '@codemirror/view';
import { indentWithTab } from '@codemirror/commands';
import { indentUnit } from '@codemirror/language';
import { openSearchPanel } from '@codemirror/search';
import { unifiedMergeView } from '@codemirror/merge';
import { oneDark } from '@codemirror/theme-one-dark';
import { javascript } from '@codemirror/lang-javascript';
import { html } from '@codemirror/lang-html';
import { css } from '@codemirror/lang-css';
import { json } from '@codemirror/lang-json';
import { markdown } from '@codemirror/lang-markdown';
import MarkdownIt from 'markdown-it';
import DOMPurify from 'dompurify';

const $ = (id) => document.getElementById(id);
const ext = (p) => (/\.([^./]+)$/.exec(p)?.[1] ?? '').toLowerCase();
const dirOf = (p) => p.slice(0, p.lastIndexOf('/') + 1);
const encodePath = (p) => p.split('/').map(encodeURIComponent).join('/');
const isHtml = (p) => /^html?$/.test(ext(p));
const isMd = (p) => /^(md|markdown)$/.test(ext(p));
const MEDIA = { img: /^(png|jpe?g|gif|webp|avif|svg|ico)$/, video: /^(mp4|webm)$/, audio: /^(mp3|ogg|wav|m4a|flac)$/ };
const mediaTag = (p) => Object.keys(MEDIA).find((t) => MEDIA[t].test(ext(p)));

async function api(method, name, params = {}, body) {
  const res = await fetch(`/api/${name}?${new URLSearchParams(params)}`, {
    method, ...(body && { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  });
  const data = await res.json();
  if (!res.ok) throw Object.assign(new Error(data.error), { status: res.status });
  return data;
}

// ---- state -------------------------------------------------------------------
let tree = { files: [], status: null };
let fileSet = new Set();
let current = null; // path
let tab = 'preview';
let hits = null; // full-text search results, or null for the tree
const open = new Set(); // expanded directories
const buffers = new Map(); // path -> {state, saved: Text, hash, external: 'changed'|'deleted'|null}
let editor = null;
let shownInEditor = null;
let diffView = null;
let frameUrl = null; // what the iframe shows
let frameFile = null; // the repository file behind it, or null for a development server
const queries = new Map(); // path -> the query it was last opened with, such as '?level=2'
let server = null; // {id, dir, url}: the development server chosen as preview source
let peek = false; // showing the selected file although a server is chosen
let epoch = 0; // discards results of superseded async work

const rawUrl = (p) => `http://${location.hostname}:${tree.previewPort}/${encodePath(p)}`;
const isDirty = (b) => !!b?.state && !b.state.doc.eq(b.saved);
const status = () => tree.status ?? {};
/** The index page directly inside a directory ('' or 'a/b/'), if any. */
const indexIn = (d) => [d + 'index.html', d + 'index.htm'].find((p) => fileSet.has(p));

/** The file a path leads to: itself, or the page or README of a directory, if any. */
function fileFor(p) {
  const dir = p && p.replace(/\/*$/, '/');
  return [p, indexIn(dir), `${dir}README.md`].find((x) => fileSet.has(x));
}
const queryOf = (p) => queries.get(p) ?? '';
// As the browser would write it, so that it can be compared with location.hash.
const hashFor = (p) => new URL(`#${encodePath(p)}${queryOf(p)}`, location.href).hash;

// ---- editor ------------------------------------------------------------------
const dark = matchMedia('(prefers-color-scheme: dark)').matches;
function language(p) {
  const e = ext(p);
  if (/^(js|mjs|cjs|jsx|ts|tsx)$/.test(e)) return javascript({ jsx: /x$/.test(e), typescript: /^ts/.test(e) });
  if (/^html?$/.test(e)) return html();
  if (e === 'css') return css();
  if (/^(json|map)$/.test(e)) return json();
  return isMd(p) ? markdown() : [];
}
function common(p, text) {
  // Pure CRLF files round-trip as CRLF; mixed endings stay untouched as literal characters.
  const crlf = text.includes('\r\n') && !/(^|[^\r])\n/.test(text) && !/\r(?!\n)/.test(text);
  const indent = /^(\t| {2,8})\S/m.exec(text)?.[1] ?? '  ';
  return [
    EditorState.lineSeparator.of(crlf ? '\r\n' : '\n'), indentUnit.of(indent), language(p),
    EditorView.lineWrapping, dark ? oneDark : [],
  ];
}
function makeBuffer(p, { text, hash }) {
  const state = EditorState.create({
    doc: text,
    extensions: [
      common(p, text), keymap.of([{ key: 'Mod-s', run: () => (save(), true) }, indentWithTab]), basicSetup,
      EditorView.updateListener.of((u) => {
        const b = buffers.get(p);
        if (!b) return;
        const was = isDirty(b);
        b.state = u.state;
        if (u.docChanged && was !== isDirty(b)) { renderTree(); renderHeader(); }
      }),
    ],
  });
  return { state, saved: state.doc, hash, external: null };
}
async function loadBuffer(p) {
  const held = buffers.get(p);
  if (held) return held;
  const data = await api('GET', 'file', { path: p });
  // Another caller may have loaded it (and the user edited it) meanwhile.
  if (!buffers.has(p)) buffers.set(p, data.text === null ? { state: null } : makeBuffer(p, data));
  return buffers.get(p);
}
function mountEditor(p, b) {
  editor ??= new EditorView({ parent: $('edit') });
  if (shownInEditor !== p || editor.state !== b.state) editor.setState(b.state);
  shownInEditor = p;
}
function dropEditor() {
  editor?.destroy();
  editor = shownInEditor = null;
}
const canFind = () => tab === 'edit' && !!editor && shownInEditor === current;
async function save(force = false) {
  const p = current;
  const b = buffers.get(p);
  if (!b?.state || b.saving || !isDirty(b)) return;
  b.saving = true;
  b.error = null;
  try {
    const { doc } = b.state;
    const text = b.state.sliceDoc();
    if (force) b.hash = (await api('GET', 'file', { path: p })).hash;
    const r = await api('PUT', 'file', { path: p }, { text, hash: b.hash });
    b.hash = r.hash;
    b.saved = doc;
    b.external = null;
  } catch (e) {
    if (e.status === 409) b.external = 'changed';
    else if (e.status === 404) b.external = 'deleted';
    else b.error = e.message;
  } finally { b.saving = false; }
  renderTree();
  renderHeader();
}
async function discard() {
  buffers.delete(current);
  shownInEditor = null;
  renderTree();
  await show();
}

// ---- preview -------------------------------------------------------------------
const md = new MarkdownIt({ html: true, linkify: true });
const slug = (s) => s.trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s/g, '-');
/** {path, query, hash} for repository-relative links, null for anything else. */
function resolveLink(from, href) {
  if (/^([a-z][a-z0-9+.-]*:|\/\/)/i.test(href)) return null;
  try {
    const u = new URL(href, `http://x/${encodePath(from)}`);
    return { path: decodeURIComponent(u.pathname.slice(1)), query: u.search, hash: decodeURIComponent(u.hash.slice(1)) };
  } catch { return null; }
}
async function followLink(from, { path, query, hash }) {
  if (path !== from) {
    const target = fileFor(path);
    if (!target) { reveal(path.replace(/\/$/, '')); return; }
    await navigate(target, isMd(target) || isHtml(target) ? 'preview' : undefined, query);
  }
  if (hash) document.getElementById(`h-${hash}`)?.scrollIntoView();
}
function renderMarkdown(p, text) {
  const keep = $('doc').dataset.path === p ? $('preview').scrollTop : 0;
  const frag = DOMPurify.sanitize(md.render(text.replace(/^\uFEFF?---\r?\n[\s\S]*?\n---\r?\n/, '')), {
    RETURN_DOM_FRAGMENT: true, SANITIZE_NAMED_PROPS: true,
    FORBID_TAGS: ['style', 'form', 'input', 'button', 'textarea', 'select'], FORBID_ATTR: ['style', 'class', 'srcset'],
  });
  for (const el of frag.querySelectorAll('[src]')) {
    const r = resolveLink(p, el.getAttribute('src'));
    if (r) el.src = rawUrl(r.path);
  }
  const seen = new Map();
  for (const h of frag.querySelectorAll('h1,h2,h3,h4,h5,h6')) {
    const s = slug(h.textContent);
    const n = seen.get(s) ?? 0;
    seen.set(s, n + 1);
    h.id = `h-${s}${n ? `-${n}` : ''}`;
  }
  for (const a of frag.querySelectorAll('a[href]')) {
    const r = resolveLink(p, a.getAttribute('href'));
    if (!r) { a.target = '_blank'; a.rel = 'noopener'; continue; }
    a.href = '#' + encodePath(r.path) + r.query;
    a.addEventListener('click', (e) => {
      if (e.ctrlKey || e.metaKey || e.shiftKey) return;
      e.preventDefault();
      followLink(p, r);
    });
  }
  $('doc').className = '';
  $('doc').replaceChildren(frag);
  $('doc').dataset.path = p;
  return keep;
}
/** The page to run for a file: itself if HTML, else the nearest index page above it. */
function pageFor(p) {
  if (isHtml(p)) return p;
  for (let d = dirOf(p); ; d = dirOf(d.slice(0, -1))) {
    const page = indexIn(d);
    if (page) return page;
    if (!d) return null;
  }
}
function setStale(on) {
  $('reload').classList.toggle('stale', on);
  $('reload').textContent = on ? 'Reload (updated)' : 'Reload';
}
function reloadFrame() {
  setStale(false);
  $('frame').src = frameUrl;
}
function openFrame(url, file) {
  // Keep a running game alive when only the selected source file changed.
  if (frameUrl !== url) { frameUrl = url; frameFile = file; reloadFrame(); }
  $('frame').hidden = false;
  $('doc').hidden = true;
}
function note(box, text) {
  const el = document.createElement('p');
  el.textContent = text;
  box.className = '';
  delete box.dataset.path;
  box.replaceChildren(el);
}
function showDoc() {
  // Leaving the game for a document: unload it so its sound stops.
  if (frameUrl) { $('frame').src = 'about:blank'; frameUrl = frameFile = null; setStale(false); }
  $('frame').hidden = true;
  $('doc').hidden = false;
}
async function showPreview(p, my) {
  if (server && !peek) { openFrame(server.url, null); return; }
  const media = mediaTag(p);
  const page = fileSet.has(p) && !isMd(p) && !media && pageFor(p);
  if (page) { openFrame(rawUrl(page) + queryOf(page), page); return; }
  let scroll = 0;
  if (!fileSet.has(p)) note($('doc'), 'This file does not exist');
  else if (isMd(p)) {
    const b = await loadBuffer(p);
    if (my !== epoch) return;
    if (b.state) scroll = renderMarkdown(p, b.state.doc.toString());
    else note($('doc'), 'This file cannot be displayed');
  } else if (media) {
    const el = document.createElement(media);
    el.src = `${rawUrl(p)}?t=${Date.now()}`;
    if (media !== 'img') el.controls = true;
    note($('doc'), '');
    $('doc').className = 'media';
    $('doc').replaceChildren(el);
  } else note($('doc'), 'No preview available');
  showDoc();
  $('preview').scrollTop = scroll;
}

// ---- diff -----------------------------------------------------------------------
async function showDiff(p, my) {
  const exists = fileSet.has(p);
  const [base, b] = await Promise.all([
    api('GET', 'base', { path: p }), exists ? loadBuffer(p) : null,
  ]);
  if (my !== epoch) return;
  const scroll = diffView?.path === p ? diffView.view.scrollDOM.scrollTop : 0;
  diffView?.view.destroy();
  diffView = null;
  if (!base.exists && !(p in status())) { note($('diff'), 'Not tracked by Git, so there is nothing to compare'); return; }
  if (base.text === null || (exists && !b.state)) { note($('diff'), 'This file cannot be compared as text'); return; }
  const now = exists ? b.state.sliceDoc() : '';
  if (base.exists === exists && base.text === now) { note($('diff'), 'No changes'); return; }
  $('diff').replaceChildren();
  const view = new EditorView({
    parent: $('diff'),
    state: EditorState.create({
      doc: now,
      extensions: [
        basicSetup, common(p, now), EditorState.readOnly.of(true), EditorView.editable.of(false),
        unifiedMergeView({ original: base.text, mergeControls: false, collapseUnchanged: { margin: 3, minSize: 6 } }),
      ],
    }),
  });
  if (scroll) view.requestMeasure({ read() {}, write() { view.scrollDOM.scrollTop = scroll; } });
  diffView = { path: p, view };
}

// ---- layout -----------------------------------------------------------------------
function renderHeader() {
  const b = buffers.get(current);
  const dirty = isDirty(b);
  $('path').textContent = (current ?? '') + (dirty ? ' ●' : '');
  document.title = `${dirty ? '● ' : ''}${current ? current.split('/').slice(-2).join('/') : 'playserve'} - ${tree.name ?? ''}`;
  for (const t of $('tabs').children) t.setAttribute('aria-selected', t.dataset.tab === tab);
  for (const id of ['preview', 'edit', 'diff']) $(id).hidden = id !== tab;
  $('save').disabled = !dirty;
  // Elsewhere the button appears only when there is something to save (e.g. previewing unsaved Markdown).
  $('save').hidden = !dirty && !(tab === 'edit' && b?.state);
  $('find').hidden = !canFind();
  renderSource();
  $('live').hidden = tab !== 'preview' || (!frameUrl && $('source').hidden);
  for (const id of ['reload', 'open', 'autolabel']) $(id).hidden = !frameUrl;
  if (frameUrl) $('open').href = frameUrl;
  // Development servers update the page themselves.
  $('auto').disabled = !frameFile;
  $('download').hidden = !fileSet.has(current);
  if (fileSet.has(current)) {
    $('download').href = `${rawUrl(current)}?download`;
    $('download').title = dirty ? 'Downloads the saved file on disk, without your unsaved edits' : `Download ${current}`;
  }

  const n = $('notice');
  n.replaceChildren();
  const button = (label, fn) => {
    const el = document.createElement('button');
    el.textContent = label;
    el.onclick = fn;
    n.append(el);
  };
  if (b?.external === 'changed') {
    n.append('This file changed on disk while you were editing.');
    button('Discard edits and reload', discard);
    button('Overwrite with my version', () => save(true));
  } else if (b?.external === 'deleted') {
    n.append('This file was deleted while you were editing. Its content now exists only in this window.');
    button('Discard edits', discard);
  } else if (b?.error) {
    n.append(`Could not save: ${b.error}`);
    button('Dismiss', () => { b.error = null; renderHeader(); });
  }
  n.hidden = !n.childNodes.length;
}
async function show() {
  const my = ++epoch;
  const p = current;
  if (!p && !(tab === 'preview' && server && !peek)) { renderHeader(); return; }
  try {
    if (tab === 'preview') await showPreview(p, my);
    else if (tab === 'diff') await showDiff(p, my);
    else {
      const b = await loadBuffer(p);
      if (my !== epoch) return;
      if (b.state) {
        $('edit').querySelector(':scope > p')?.remove();
        mountEditor(p, b);
      } else {
        dropEditor();
        note($('edit'), 'This file cannot be edited (binary, not UTF-8, or over 2 MB)');
      }
    }
  } catch (e) {
    if (my !== epoch) return;
    const text = e.status === 404 ? 'This file does not exist' : `Could not load: ${e.message}`;
    if (tab === 'preview') { note($('doc'), text); showDoc(); } else {
      if (tab === 'edit') dropEditor();
      note($(tab), text);
    }
  }
  if (my === epoch) renderHeader();
}
const expandTo = (parts) => parts.forEach((_, i) => open.add(parts.slice(0, i + 1).join('/')));
function reveal(dir) {
  expandTo(dir.split('/'));
  hits = null;
  renderTree();
}
async function navigate(p, wanted, query = '') {
  current = p;
  queries.set(p, query);
  // Documents, and files the chosen server is not about, are shown themselves.
  peek = !!server && (isMd(p) || !!mediaTag(p) || !(server.dir === '' || p.startsWith(`${server.dir}/`)));
  // Documents and pages open for viewing, code for reading; a deleted file only has a diff.
  tab = !fileSet.has(p) && p in status() ? 'diff'
    : wanted ?? ($('only').checked ? 'diff' : isMd(p) || isHtml(p) || mediaTag(p) ? 'preview' : 'edit');
  const hash = hashFor(p);
  if (location.hash !== hash) history.pushState(null, '', hash);
  expandTo(p.split('/').slice(0, -1));
  renderTree();
  $('tree').querySelector('[aria-current]')?.scrollIntoView({ block: 'nearest' });
  loadScripts();
  await show();
}

// ---- tree ------------------------------------------------------------------------------
function row(name, depth, cls, mark, onclick) {
  const el = document.createElement('button');
  el.className = cls;
  el.style.setProperty('--d', depth);
  const n = document.createElement('span');
  n.className = 'n';
  n.textContent = name;
  el.append(n);
  if (mark) {
    const m = document.createElement('span');
    m.textContent = mark;
    el.append(m);
  }
  el.onclick = onclick;
  return el;
}
function para(text) {
  const p = document.createElement('p');
  p.textContent = text;
  return p;
}
function hitRows() {
  const out = [para(hits.busy ? 'Searching…' : `“${hits.q}”: ${hits.list.length}${hits.more ? '+' : ''} ${hits.list.length === 1 ? 'match' : 'matches'}`)];
  for (const h of hits.list) {
    const el = row(`${h.path}:${h.line}`, 0, 'hit', '', () => gotoLine(h.path, h.line));
    const c = document.createElement('code');
    c.textContent = h.text;
    el.append(c);
    el.title = h.path;
    out.push(el);
  }
  return out;
}
const { compare } = new Intl.Collator('en', { numeric: true });
const byName = (a, b) => compare(a[0], b[0]);
function treeRows(st) {
  const out = [];
  const q = $('filter').value.trim().toLowerCase();
  const only = $('only').checked;
  // Deleted files are changes, not files: list them only in the changes view.
  const all = new Set([...tree.files, ...(only ? Object.keys(st).filter((p) => st[p] === 'D') : [])]);
  for (const [p, b] of buffers) if (isDirty(b)) all.add(p);
  const newDir = () => ({ dirs: new Map(), files: [], changed: false });
  const top = newDir();
  for (const p of all) {
    if ((q && !p.toLowerCase().includes(q)) || (only && !st[p])) continue;
    const parts = p.split('/');
    const name = parts.pop();
    let node = top;
    for (const part of parts) {
      if (!node.dirs.has(part)) node.dirs.set(part, newDir());
      node = node.dirs.get(part);
      if (st[p]) node.changed = true;
    }
    node.files.push([name, p]);
  }
  (function emit(node, prefix, depth) {
    for (const [name, child] of [...node.dirs].sort(byName)) {
      const d = prefix + name;
      const expanded = !!q || only || open.has(d);
      const el = row(name, depth, 'dir', child.changed ? '•' : '', () => {
        const opening = !open.delete(d);
        if (opening) open.add(d);
        // Filtered views are always expanded, so a click there does not open anything.
        const page = opening && !q && !only && $('index').checked && indexIn(d + '/');
        if (!page) { renderTree(); return; }
        const { scrollTop } = $('tree');
        navigate(page, 'preview');
        $('tree').scrollTop = scrollTop; // keep the clicked folder in place
      });
      if (child.changed) el.lastChild.className = 'M';
      el.setAttribute('aria-expanded', expanded);
      el.dataset.key = d + '/';
      out.push(el);
      if (expanded) emit(child, d + '/', depth + 1);
    }
    for (const [name, p] of node.files.sort(byName)) {
      const dirty = isDirty(buffers.get(p));
      const el = row(name, depth, dirty ? 'dirty' : st[p] ?? '', (dirty ? '●' : '') + (st[p] ?? ''), () => navigate(p));
      if (p === current) el.setAttribute('aria-current', 'true');
      el.dataset.key = el.title = p;
      out.push(el);
    }
  })(top, '', 0);
  if (!out.length) out.push(para('No matching files'));
  if (tree.truncated) out.unshift(para('Too many files; showing only some of them.'));
  return out;
}
function renderTree() {
  const box = $('tree');
  const st = status();
  $('count').textContent = tree.status ? `(${Object.keys(st).length})` : '(not a Git repo)';
  const focused = box.contains(document.activeElement) ? document.activeElement.dataset.key : null;
  const { scrollTop } = box;
  box.replaceChildren(...(hits ? hitRows() : treeRows(st)));
  box.scrollTop = scrollTop;
  if (focused) [...box.children].find((e) => e.dataset.key === focused)?.focus({ preventScroll: true });
}
async function gotoLine(p, line) {
  await navigate(p, 'edit');
  if (current !== p || shownInEditor !== p) return;
  const at = editor.state.doc.line(Math.min(line, editor.state.doc.lines));
  editor.dispatch({ selection: EditorSelection.cursor(at.from), effects: EditorView.scrollIntoView(at.from, { y: 'center' }) });
  editor.focus();
}

// ---- scripts and console -------------------------------------------------------------------
const runs = new Map(); // id -> {id, dir, name, state, code, urls}
const mine = new Set(); // ids started from this window: their server becomes the preview
let scripts = { dir: '', scripts: [] };
let scriptsAt = null; // directory `scripts` was loaded for
let runError = null;
let shownRun = null; // id
let log = { epoch: 0, end: 0 }; // how much of shownRun's output is in #log
const MARK = { running: '●', stopping: '●', ok: '✓', failed: '✗', stopped: '■' };
const isLive = (r) => r?.state === 'running' || r?.state === 'stopping';
const idOf = (dir, name) => JSON.stringify([dir, name]); // as in runner.mjs

function el(tag, props, ...children) {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...children);
  return e;
}
const markOf = (r) => el('span', { className: r.state, title: r.state }, MARK[r.state] + (r.state === 'failed' && r.code !== null ? r.code : ''));
/** Rebuild a list of buttons without dropping keyboard focus; buttons are matched by data-key. */
function refill(box, children) {
  const focused = box.contains(document.activeElement) ? document.activeElement.dataset.key : null;
  box.replaceChildren(...children);
  if (focused) [...box.querySelectorAll('button')].find((b) => b.dataset.key === focused)?.focus({ preventScroll: true });
}

async function loadScripts(force = false) {
  const at = dirOf(current ?? '');
  if (at === scriptsAt && !force) return;
  scriptsAt = at;
  const found = await api('GET', 'scripts', { path: current ?? '' }).catch((e) => ({ dir: '', scripts: [], error: e.message }));
  if (scriptsAt !== at) return;
  scripts = found;
  runError = null;
  renderScripts();
}
async function startScript(dir, name) {
  const id = idOf(dir, name);
  mine.add(id);
  runError = null;
  try {
    applyRun(await api('POST', 'run', {}, { dir, name })); // may arrive before its event
    openConsole(id);
  } catch (e) {
    runError = `Could not run ${name}: ${e.message}`;
    renderScripts();
  }
}
const command = (name, id) => api('POST', name, {}, { id }).catch((e) => { if (e.status !== 404) console.error(e); });

function scriptRow(dir, name, title, label = name) {
  const id = idOf(dir, name);
  const r = runs.get(id);
  const main = el('button', {
    className: 'name', title, onclick: () => (runs.has(id) ? openConsole(id) : startScript(dir, name)),
  }, label);
  if (r) main.append(' ', markOf(r));
  const url = r?.urls[0];
  if (url) main.append(` :${new URL(url).port}`);
  const act = isLive(r)
    ? el('button', { title: `Stop ${name}`, ariaLabel: `Stop ${name}`, disabled: r.state === 'stopping', onclick: () => command('stop', id) }, '■')
    : el('button', { title: `Run ${name}`, ariaLabel: `Run ${name}`, onclick: () => startScript(dir, name) }, '▶');
  main.dataset.key = `name ${id}`;
  act.dataset.key = `act ${id}`;
  return el('div', { className: 'script' }, main, act);
}
function renderScripts() {
  const rows = scripts.scripts.map((s) => scriptRow(scripts.dir, s.name, s.command));
  // Whatever still runs elsewhere stays in reach.
  for (const r of runs.values()) {
    if (isLive(r) && !(r.dir === scripts.dir && scripts.scripts.some((s) => s.name === r.name))) {
      rows.push(scriptRow(r.dir, r.name, r.dir, `${r.dir || tree.name}: ${r.name}`));
    }
  }
  const notes = [scripts.error, runError].filter(Boolean).map(para);
  $('scripts').hidden = !rows.length && !notes.length;
  refill($('scripts'), [para(`Scripts (${scripts.dir || tree.name})`), ...notes, ...rows]);
}
function renderConsole() {
  const all = [...runs.values()];
  const shown = !$('console').hidden;
  const b = $('toggle');
  b.hidden = !all.length && !shown;
  b.setAttribute('aria-expanded', shown);
  b.replaceChildren('Console');
  const mark = all.find((r) => r.state === 'failed') ?? all.find(isLive);
  if (mark) b.append(' ', markOf(mark));
  if (!shown) return;
  refill($('runs'), all.map((r) => {
    const t = el('button', { role: 'tab', title: r.dir || tree.name, onclick: () => openConsole(r.id) }, markOf(r), ` ${r.name}`);
    if (all.some((o) => o !== r && o.name === r.name)) t.append(` (${r.dir || tree.name})`);
    t.setAttribute('aria-selected', r.id === shownRun);
    t.dataset.key = r.id;
    return t;
  }));
  $('stop').disabled = runs.get(shownRun)?.state !== 'running';
  $('clear').disabled = !runs.has(shownRun);
}
function openConsole(id = shownRun) {
  if (!runs.has(id)) id = [...runs.keys()].at(-1) ?? null;
  if (id !== shownRun) {
    shownRun = id;
    log = { epoch: 0, end: 0 };
    $('log').replaceChildren();
  }
  $('console').hidden = false;
  renderConsole();
  pullLog();
}
function closeConsole() {
  $('console').hidden = true;
  renderConsole();
}
let pulling = false;
let pullAgain = false;
async function pullLog() {
  if (pulling) { pullAgain = true; return; }
  pulling = true;
  do {
    pullAgain = false;
    const id = shownRun;
    if (!id || $('console').hidden) break;
    const box = $('log');
    // Start over now and then, so a chatty script does not grow the page without limit.
    const have = box.textContent.length > 1_000_000 ? { epoch: 0, end: 0 } : log;
    let failure = null;
    const r = await api('GET', 'output', { id, epoch: have.epoch, from: have.end }).catch((e) => { failure = e; });
    if (id !== shownRun) { pullAgain = true; continue; }
    if (!r) {
      box.replaceChildren(`Could not load the output: ${failure.message}`);
      log = { epoch: 0, end: 0 };
      break;
    }
    const follow = box.scrollHeight - box.scrollTop - box.clientHeight < 30;
    if (r.epoch !== have.epoch || r.from !== have.end) box.replaceChildren(r.text); else if (r.text) box.append(r.text);
    log = { epoch: r.epoch, end: r.end };
    if (follow) box.scrollTop = box.scrollHeight;
  } while (pullAgain);
  pulling = false;
}
/** Under WSL a new port takes about a second to become reachable from a browser on Windows. */
async function reachable(url) {
  for (const end = Date.now() + 10000; Date.now() < end;) {
    try { await fetch(url, { mode: 'no-cors', cache: 'no-store', signal: AbortSignal.timeout(3000) }); return; } catch { /* not yet */ }
    await new Promise((ok) => { setTimeout(ok, 200); });
  }
}
async function previewServer({ id, dir, urls: [url] }) {
  await reachable(url);
  if (!runs.get(id)?.urls.includes(url)) return; // ended meanwhile
  server = { id, dir, url };
  peek = false;
  if (tab === 'preview') show(); else renderHeader();
}
function applyRun(r) {
  const before = runs.get(r.id);
  if (before?.rev > r.rev) return;
  if (r.gone) runs.delete(r.id); else runs.set(r.id, r);
  if (r.gone && r.id === shownRun) {
    shownRun = null;
    $('log').replaceChildren();
    if (runs.size) { if (!$('console').hidden) openConsole(); } else $('console').hidden = true;
  }
  let moved = false;
  if (server?.id === r.id && !r.urls?.includes(server.url)) {
    server = null;
    peek = false;
    moved = true;
  }
  if (mine.has(r.id) && r.urls?.length && !before?.urls.length) previewServer(r);
  renderScripts();
  renderConsole();
  if (moved && tab === 'preview') show(); else renderHeader();
}
async function loadRuns() {
  const list = await api('GET', 'runs');
  for (const id of [...runs.keys()]) if (!list.some((r) => r.id === id)) applyRun({ id, gone: true });
  list.forEach(applyRun);
  pullLog();
}
function renderSource() {
  const box = $('source');
  const options = [...runs.values()].flatMap((r) => r.urls.map((url) => ({ id: r.id, dir: r.dir, url, name: r.name })));
  box.hidden = !options.length;
  const key = JSON.stringify(options);
  if (box.dataset.key !== key) { // rebuilding would close an open menu
    box.dataset.key = key;
    box.replaceChildren(new Option('Files', ''), ...options.map((o) => new Option(`${o.name} ${new URL(o.url).host}`, o.url)));
  }
  box.value = server && !peek ? server.url : '';
  box.onchange = () => {
    const o = options.find((x) => x.url === box.value);
    server = o ? { id: o.id, dir: o.dir, url: o.url } : null;
    peek = false;
    show();
  };
}

// ---- external changes ---------------------------------------------------------------------
async function refreshTree() {
  tree = await api('GET', 'tree');
  fileSet = new Set(tree.files);
  $('root').textContent = tree.name;
  $('root').title = tree.root;
  $('only').disabled = !tree.status;
  if (!tree.status) $('only').checked = false;
}
async function syncBuffer(p) {
  const b = buffers.get(p);
  if (!b || b.saving) return;
  if (!b.state) { buffers.delete(p); return; }
  let data;
  try { data = await api('GET', 'file', { path: p }); } catch (e) {
    if (e.status !== 404) return;
    if (isDirty(b)) b.external = 'deleted'; else buffers.delete(p);
    return;
  }
  if (buffers.get(p) !== b || b.saving || data.hash === b.hash) return;
  if (isDirty(b)) { b.external = 'changed'; return; }
  if (data.text === null) { buffers.set(p, { state: null }); return; }
  // Follow the agent's edit without losing the reader's place.
  const fresh = makeBuffer(p, data);
  const anchor = Math.min(b.state.selection.main.head, fresh.state.doc.length);
  fresh.state = fresh.state.update({ selection: { anchor } }).state;
  buffers.set(p, fresh);
  if (shownInEditor === p) {
    const y = editor.scrollDOM.scrollTop;
    editor.setState(fresh.state);
    editor.requestMeasure({ read() {}, write(_, v) { v.scrollDOM.scrollTop = y; } });
  }
}
let queue = Promise.resolve();
/** changed: list of paths, or null when events may have been missed. */
function onChange(changed) {
  queue = queue.then(async () => {
    await refreshTree();
    // The address may name a folder that has only now appeared.
    if (current && !fileSet.has(current) && fileFor(current)) await openHash();
    await Promise.all((changed ?? [...buffers.keys()]).map(syncBuffer));
    renderTree();
    if (!changed || changed.some((p) => /(^|\/)package\.json$/.test(p))) loadScripts(true);
    if (frameFile && changed?.some((p) => p.startsWith(dirOf(frameFile)) && !isMd(p))) {
      if ($('auto').checked) reloadFrame(); else setStale(true);
    }
    if (tab === 'diff' || !changed || changed.includes(current)) await show(); else renderHeader();
  }).catch((e) => console.error(e));
  return queue;
}

// ---- wiring ------------------------------------------------------------------------------------
$('tabs').onclick = (e) => { if (e.target.dataset.tab) { tab = e.target.dataset.tab; show(); } };
$('save').onclick = () => save();
$('find').onclick = () => openSearchPanel(editor);
$('reload').onclick = reloadFrame;
$('frame').onload = () => {
  // Hand the keyboard to the game, unless the user is typing in the sidebar.
  if (tab === 'preview' && frameFile && document.activeElement !== $('filter')) $('frame').focus();
};
$('filter').oninput = () => { hits = null; renderTree(); };
$('filter').onkeydown = async (e) => {
  if (e.key === 'Escape') { $('filter').value = ''; hits = null; renderTree(); }
  if (e.key !== 'Enter' || e.isComposing) return;
  const q = $('filter').value.trim();
  if (!q) return;
  const mine = hits = { q, list: [], busy: true };
  renderTree();
  const r = await api('GET', 'search', { q }).catch(() => ({ hits: [] }));
  if (hits !== mine) return;
  hits = { q, list: r.hits, more: r.more };
  renderTree();
};
$('only').onchange = () => { hits = null; renderTree(); };
$('index').checked = localStorage.getItem('index') !== '0';
$('index').onchange = () => localStorage.setItem('index', $('index').checked ? '1' : '0');
$('auto').checked = localStorage.getItem('auto') === '1';
$('auto').onchange = () => {
  localStorage.setItem('auto', $('auto').checked ? '1' : '0');
  if ($('auto').checked && $('reload').classList.contains('stale')) reloadFrame();
};
addEventListener('keydown', (e) => {
  // When focused, the editor's own keymap handles these (and prevents default).
  if (e.defaultPrevented || !(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey) return;
  const key = e.key.toLowerCase();
  if (key === 's') {
    e.preventDefault();
    save();
  } else if (key === 'f' && canFind()) {
    // The browser's find misses lines the editor has not drawn.
    e.preventDefault();
    openSearchPanel(editor);
  }
});
addEventListener('beforeunload', (e) => { if ([...buffers.values()].some(isDirty)) e.preventDefault(); });
/** Open what the address names, as in #docs/game/?level=2. Returns false if it names nothing. */
async function openHash() {
  // A "?" in a file name is written %3F.
  const [, raw, query] = /^#?([^?]*)(.*)$/.exec(location.hash);
  let p;
  try { p = decodeURIComponent(raw); } catch { return false; }
  if (!p && !query) return false;
  p = fileFor(p) ?? p;
  if (!p) return false;
  if (p === current && query === queryOf(p)) return true;
  queries.set(p, query);
  // Replace a directory's address by its file's: pushing would trap the Back button.
  history.replaceState(null, '', hashFor(p));
  await navigate(p, query && isHtml(p) ? 'preview' : undefined, query);
  return true;
}
addEventListener('popstate', openHash);

$('toggle').onclick = () => { if ($('console').hidden) openConsole(); else closeConsole(); };
$('close').onclick = closeConsole;
$('stop').onclick = () => command('stop', shownRun);
$('clear').onclick = () => command('clear', shownRun);

$('side').style.width = localStorage.getItem('side') ?? '';
$('split').onpointerdown = (e) => {
  $('split').setPointerCapture(e.pointerId);
  $('split').onpointermove = (m) => { $('side').style.width = `${Math.max(180, Math.min(innerWidth - 300, m.clientX))}px`; };
  $('split').onlostpointercapture = () => {
    $('split').onpointermove = null;
    localStorage.setItem('side', $('side').style.width);
  };
};
$('console').style.height = localStorage.getItem('console') ?? '';
$('hsplit').onpointerdown = (e) => {
  $('hsplit').setPointerCapture(e.pointerId);
  $('hsplit').onpointermove = (m) => { $('console').style.height = `${Math.max(80, innerHeight - m.clientY)}px`; };
  $('hsplit').onlostpointercapture = () => {
    $('hsplit').onpointermove = null;
    localStorage.setItem('console', $('console').style.height);
  };
};

await refreshTree();
if (!await openHash()) {
  const first = fileSet.has('README.md') ? 'README.md' : indexIn('');
  if (first) await navigate(first); else { renderTree(); renderHeader(); loadScripts(); }
}

const HIDE_GRACE = 10_000;
let rev = tree.rev; // the last change this page was told about
let events = null;
let hiding = null;
function connect() {
  events = new EventSource(`/api/events?since=${rev}`);
  events.onmessage = (e) => {
    const { changed, rev: now } = JSON.parse(e.data);
    rev = now;
    onChange(changed);
  };
  events.addEventListener('run', (e) => applyRun(JSON.parse(e.data)));
  events.addEventListener('log', (e) => { if (JSON.parse(e.data).id === shownRun) pullLog(); });
  // Connect anew rather than let the browser retry: its address would name an old change.
  events.onerror = () => {
    $('conn').hidden = false;
    disconnect();
    setTimeout(follow, 1000);
  };
  events.onopen = () => { $('conn').hidden = true; loadRuns().catch((e) => console.error(e)); };
}
function disconnect() {
  events?.close();
  events = null;
}
/** The server watches the files only while a page is connected, so stay connected only while visible. */
function follow() {
  clearTimeout(hiding);
  if (!document.hidden) { if (!events) connect(); } else if (events) hiding = setTimeout(disconnect, HIDE_GRACE);
}
document.addEventListener('visibilitychange', follow);
follow();
