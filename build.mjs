// Bundles the UI, and collects the licenses of the packages that end up in the bundle.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

process.chdir(path.dirname(fileURLToPath(import.meta.url)));
const { metafile } = await build({
  entryPoints: ['src/app.js'], outfile: 'public/app.js',
  bundle: true, minify: true, format: 'esm', target: 'es2022', metafile: true, logLevel: 'info',
});

const dirs = new Set(Object.keys(metafile.inputs)
  .map((p) => /^.*node_modules\/(?:@[^/]+\/)?[^/]+/.exec(p)?.[0]).filter(Boolean));
const parts = [...dirs].sort().map((dir) => {
  const { name, version, license } = JSON.parse(fs.readFileSync(`${dir}/package.json`, 'utf8'));
  const file = fs.readdirSync(dir).filter((f) => /^licen[sc]e/i.test(f)).sort()[0];
  if (!file) throw new Error(`No license file in ${dir}`);
  const text = fs.readFileSync(`${dir}/${file}`, 'utf8').replace(/\r\n/g, '\n').replace(/^\n+|\s+$/g, '');
  return `${name} ${version} (${license})\n\n${text}\n`;
});
fs.writeFileSync('public/THIRD-PARTY-LICENSES.txt',
  ['public/app.js contains the following third-party packages.\n', ...parts].join(`\n${'-'.repeat(78)}\n\n`));
