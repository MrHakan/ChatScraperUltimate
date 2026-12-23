import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { forEachLimit } from '../src/net.js';

const files = ['index.js', ...['src', 'scripts', 'test'].flatMap(dir => fs.readdirSync(dir, { recursive: true }).filter(name => name.endsWith('.js')).map(name => path.join(dir, name)))];
let failed = 0;
await forEachLimit(files, 8, async file => {
    try { await promisify(execFile)(process.execPath, ['--check', file]); }
    catch (error) { failed++; console.error(error.stderr); }
});
console.log(failed ? `${failed} of ${files.length} files have syntax errors` : `${files.length} files parse`);
process.exitCode = failed ? 1 : 0;
