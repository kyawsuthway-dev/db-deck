// Runs DB Deck's tests with Node's own runner (node:test). Each test file is bundled by esbuild the way the
// extension's Node code is (same externals), into /tmp, and run there with `node --test`. No dependencies beyond
// the project's esbuild; runs in the Docker `node` service (task test, task test:db) and on CI.
//
//   node scripts/test.mjs pure [pattern]   tests that need no database (test/pure)
//   node scripts/test.mjs db [pattern]     tests against the Docker test databases (test/db)
import * as esbuild from 'esbuild';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { NODE_EXTERNALS } from './externals.mjs';

const [kind, pattern = ''] = process.argv.slice(2);
if (kind !== 'pure' && kind !== 'db') {
  console.error('Usage: node scripts/test.mjs pure|db [pattern]');
  process.exit(2);
}

const dir = join('test', kind);
const files = existsSync(dir)
  ? readdirSync(dir)
      .filter((f) => f.endsWith('.test.ts') && f.includes(pattern))
      .sort()
      .map((f) => join(dir, f))
  : [];
if (!files.length) {
  console.error(`No test files in ${dir}${pattern ? ` matching "${pattern}"` : ''}.`);
  process.exit(1);
}

const out = join('/tmp/dbdeck-test', kind);
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
await esbuild.build({
  entryPoints: files,
  outdir: out,
  bundle: true,
  format: 'cjs',
  platform: 'node',
  target: 'node20',
  external: NODE_EXTERNALS,
  sourcemap: 'inline',
  logLevel: 'warning',
});
// sql.js finds its WebAssembly next to the code that loads it, as in dist/.
copyFileSync('node_modules/sql.js/dist/sql-wasm.wasm', join(out, 'sql-wasm.wasm'));

const outputs = files.map((f) => join(out, f.slice(dir.length + 1).replace(/\.ts$/, '.js')));
// Database test files run one at a time: run together, every service competes for the same machine and timing tests
// (Cancel within a second) become flaky.
const result = spawnSync(process.execPath, ['--enable-source-maps', '--test', '--test-reporter=spec', ...(kind === 'db' ? ['--test-concurrency=1'] : []), ...outputs], { stdio: 'inherit' });
process.exit(result.status ?? 1);
