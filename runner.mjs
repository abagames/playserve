// Runs package.json scripts, keeps their output, and finds the local servers they announce.
import { spawn } from 'node:child_process';

const MAX_LOG = 500_000; // characters kept per run; trimmed to half when exceeded
const KILL_AFTER = 3000;
const ANSI = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\^_=>])/g;
const PARTIAL = /(?:\x1b(?:\[[0-?]*[ -/]*|\][^\x07\x1b]{0,500}\x1b?)?|\r)$/;
const LOCAL_URL = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):\d+[^\s"'<>`]*/g;

/** The page in "vite --open /dev.html"; servers announce only their root. */
const openPath = (command) => /\s--open[= ]["']?(\/[^\s"';&|]*|[^\s"';&|]+\.html?)/.exec(command)?.[1];

export const runId = (dir, name) => JSON.stringify([dir, name]);

/** emit(event, data): 'run' when a run changes, 'log' when it has more output. */
export function createRunner({ emit, ownPorts }) {
  const runs = new Map();
  // Lets the UI ignore a view that arrives after a newer one; keeps growing across restarts.
  let revs = Date.now();
  const view = ({ id, dir, name, state, code, urls, rev }) => ({ id, dir, name, state, code, urls, rev });
  const changed = (run) => { run.rev = ++revs; emit('run', view(run)); };

  function findUrls(run, text) {
    const lines = (run.line + text).split('\n');
    run.line = lines.pop().slice(-2000);
    let found = false;
    for (const line of lines) {
      if (/^[>$] /.test(line)) continue; // the package manager echoing the command itself
      for (const [raw] of line.matchAll(LOCAL_URL)) {
        let url;
        try { url = new URL(raw.replace(/[),.;:\]]+$/, '')); } catch { continue; }
        // Not usable as (or in a CSP for) an iframe address.
        if (/^(0\.0\.0\.0|\[::1?\])$/.test(url.hostname)) url.hostname = 'localhost';
        if (ownPorts.includes(Number(url.port)) || run.urls.length >= 5) continue;
        if (run.urls.some((u) => new URL(u).origin === url.origin)) continue;
        if (!run.urls.length && run.page) {
          const page = new URL(run.page, url);
          if (page.origin === url.origin) url = page;
        }
        run.urls.push(url.href);
        found = true;
      }
    }
    return found;
  }
  function append(run, text) {
    if (!text) return;
    run.log += text;
    run.end += text.length;
    if (run.log.length > MAX_LOG) {
      const cut = run.log.length - MAX_LOG / 2;
      const nl = run.log.indexOf('\n', cut);
      run.log = run.log.slice(nl < 0 ? cut : nl + 1);
    }
    if (run.state === 'running' && findUrls(run, text)) changed(run);
    run.ping ??= setTimeout(() => { run.ping = null; emit('log', { id: run.id }); }, 100);
  }
  function capture(run, stream) {
    let held = ''; // an escape sequence or CRLF cut in two by a chunk boundary
    stream.setEncoding('utf8');
    stream.on('data', (chunk) => {
      const text = held + chunk;
      held = PARTIAL.exec(text)?.[0] ?? '';
      append(run, text.slice(0, text.length - held.length).replace(ANSI, '').replace(/\r\n?/g, '\n'));
    });
  }
  // Scripts lead their own process group, so this reaches what npm started as well.
  function kill(run, signal) {
    if (!run.child.pid || run.finished) return;
    try { process.kill(-run.child.pid, signal); } catch { /* already gone */ }
  }

  return {
    list: () => [...runs.values()].map(view),
    start({ dir, name, command, cwd, manager }) {
      const id = runId(dir, name);
      const old = runs.get(id);
      if (old && !old.finished) return null;
      const env = { ...process.env, NO_COLOR: '1' };
      delete env.FORCE_COLOR;
      const child = spawn(manager, ['run', name], { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
      const run = {
        id, dir, name, child, state: 'running', code: null, urls: [], finished: false,
        epoch: (old?.epoch ?? 0) + 1, log: '', end: 0, line: '', ping: null, page: openPath(command),
      };
      run.done = new Promise((resolve) => {
        const finish = (code, signal) => {
          if (run.finished) return;
          run.finished = true;
          clearTimeout(run.killer);
          const stopped = run.state === 'stopping';
          run.state = stopped ? 'stopped' : code === 0 ? 'ok' : 'failed';
          run.code = code;
          run.urls = [];
          append(run, `\n[${stopped ? 'stopped' : signal ? `killed by ${signal}` : `exited with code ${code}`}]\n`);
          changed(run);
          resolve();
        };
        child.on('error', (e) => { append(run, `${e.message}\n`); finish(null, null); });
        child.on('close', finish);
      });
      capture(run, child.stdout);
      capture(run, child.stderr);
      runs.set(id, run);
      changed(run);
      return view(run);
    },
    stop(id) {
      const run = runs.get(id);
      if (!run) return false;
      if (run.state !== 'running') return true;
      run.state = 'stopping';
      run.urls = [];
      changed(run);
      kill(run, 'SIGTERM');
      run.killer = setTimeout(() => {
        kill(run, 'SIGKILL');
        // Anything that left the group may still hold the pipes open.
        run.child.stdout.destroy();
        run.child.stderr.destroy();
      }, KILL_AFTER);
      return true;
    },
    /** Empties the output of a running script; forgets a finished one. */
    clear(id) {
      const run = runs.get(id);
      if (!run) return false;
      if (run.finished) {
        runs.delete(id);
        emit('run', { id, gone: true });
      } else {
        run.epoch++;
        run.log = '';
        run.end = 0;
        emit('log', { id });
      }
      return true;
    },
    /** Output after `from`, or all that is kept when the caller's copy cannot be continued. */
    log(id, epoch, from) {
      const run = runs.get(id);
      if (!run) return null;
      const first = run.end - run.log.length;
      const at = epoch === run.epoch && from >= first && from <= run.end ? from : first;
      return { epoch: run.epoch, from: at, end: run.end, text: run.log.slice(at - first) };
    },
    async close() {
      const live = [...runs.values()].filter((r) => !r.finished);
      for (const run of live) this.stop(run.id);
      await Promise.all(live.map((r) => r.done));
    },
    killNow() { for (const run of runs.values()) kill(run, 'SIGKILL'); },
  };
}
