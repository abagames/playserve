# playserve

A lightweight local server for agent-driven browser game development.
It provides a file tree, previews of HTML, Markdown, images, audio and video, a minimal editor, and a diff view.

```sh
node server.mjs <repository> [-p 4100]
```

Requires Node.js 20 or later. The built UI is included, so `npm install` is not needed.

Open `http://localhost:4100/`. Previews are served from the next port (4101).

### Starting it from an agent or script

- The server runs until stopped, so start it in the background. It is ready once it prints its URLs.
- If the port is in use, it exits with code 1. Another playserve may be running there: leave it alone and pick another port. Each instance uses two, so go up in steps of 2 (`-p 4102`).
- Link to a file with `http://localhost:4100/#path/to/index.html`, relative to the repository. A folder opens its index page, and a query is passed on to the page: `http://localhost:4100/#path/to/?level=2`.
- Stop it with Ctrl+C or SIGTERM. SIGKILL leaves running scripts behind.

## Usage

- **Preview**: For a JS file and the like, shows `index.html` (or `index.htm`) from the nearest folder at or above it. When files change, the button reads "Reload (updated)"; turn on "Auto reload" to reload automatically.
- **Watching for changes**: Files are checked about every second, or every 3 seconds after 30 seconds without a change. Checking stops when no playserve window is open or all have been hidden for about 10 seconds; a window catches up when it is shown again.
- **Show index**: When on (the default), opening a folder in the tree previews the `index.html` (or `index.htm`) directly inside it. Has no effect while "Changed only" or a name filter is active.
- **Edit**: Ctrl+S saves. Ctrl+F or the "Find / Replace" button searches and replaces within the open file. If the file changes on disk while you are editing, you get a warning and nothing is overwritten.
- **Diff**: Shows the differences from Git HEAD. "Changed only" limits the tree to changed files. Modified (M) and added (A) marks are always shown, deleted (D) only with "Changed only". Not available for files ignored by `.gitignore` (such as `tmp/`) or outside a Git repository.
- **Download**: "Download" in the header downloads the selected file as it is on disk, without unsaved edits.
- **Scripts**: Run and stop the scripts of the `package.json` nearest to the selected file from the bottom of the sidebar. Uses npm, pnpm, yarn or bun depending on the lock file. Quitting playserve also stops running scripts.
- **Console**: Shows script output at the bottom of the window. It opens when you run a script; close it with "×" or "Console" in the header (scripts keep running). "Clear" empties the output, and removes a finished script from the list.
- **Development servers**: When a URL such as `http://localhost:5173/` appears in the output, it becomes available as a preview source. The preview switches automatically to a server started from the same window. If the script names a page to open, as in `vite --open /dev.html`, that page is shown.
- **Search**: Type in the box at the top left to filter by file name; press Enter to search file contents.

## Limitations

- `.git` and `node_modules` are not shown in the tree. Only UTF-8 text files up to 2 MB can be edited.
- Files cannot be created, deleted or renamed. There is no replace across files, and no Git write operations.
- Scripts cannot be given arguments or keyboard input. They cannot be run on Windows (WSL works).
- The edit API and script execution have no authentication. Other users of the same machine can reach them, so do not run playserve on a shared machine.
- Listens on 127.0.0.1 only. Games run on a different origin from the UI, so they cannot call the edit API, but they can read the files in the repository (except `.git`).
- Only open repositories you trust: a previewed page can read files such as `.env` and send them elsewhere.

## Development

Run `npm install` to install the development dependencies. After changing `src/app.js`, run `npm run build` and commit the generated `public/app.js` and `public/THIRD-PARTY-LICENSES.txt` as well.

`npm test` runs the server tests. `npm run test:ui` builds the UI and tests it in Chromium; run `npx playwright install chromium` once beforehand.

## License

[MIT](LICENSE). For the licenses of the libraries included in `public/app.js`, see [THIRD-PARTY-LICENSES.txt](public/THIRD-PARTY-LICENSES.txt).
