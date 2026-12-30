import {build} from 'esbuild';
import {mkdir, writeFile, readFile} from 'node:fs/promises';

const target = 'static/build';
await mkdir(target, {recursive: true});
const shared = {
  bundle: true, minify: true, format: 'iife', target: 'es2022', platform: 'browser',
  define: {'process.env.NODE_ENV': '"production"'}, legalComments: 'eof',
  logLevel: 'info', charset: 'utf8'
};
await build({...shared, entryPoints: ['frontend/runtime/index.ts'], globalName: 'CmuxRuntime', outfile: target + '/runtime.js'});
await build({...shared, entryPoints: ['frontend/panels.ts'], outfile: target + '/panels.js'});
// Distribute bundled runtime licenses in offline packages.
const license = await Promise.all(['marked', 'react', 'react-dom', 'scheduler', '@xterm/addon-unicode-graphemes'].map(async name => {
  return name + '\n' + await readFile('node_modules/' + name + '/LICENSE', 'utf8');
}));
await writeFile(target + '/licenses.txt', license.join('\n'));

await build({
  entryPoints: ['worker/index.ts'], bundle: true, platform: 'node', target: 'node24',
  format: 'esm', outfile: 'dist/worker.mjs', external: ['playwright-core'], logLevel: 'info'
});
