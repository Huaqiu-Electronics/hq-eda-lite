#!/usr/bin/env node
import { mkdir, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { convertFile } from './files.js';

async function runFile(input, output) {
  const report = item => console.error(input + (item.line ? ':' + item.line + ':' + item.column : '') + ': ' + item.message);
  try {
    const { warnings } = await convertFile(input, output);
    for (const warning of warnings) report(warning);
    return true;
  } catch (error) {
    report(error);
    return false;
  }
}

async function main(args) {
  if (args.length !== 2) throw new Error('Usage: kicad-to-venus <file|directory> <output.fpt|directory>');
  const [input, output] = args;
  const info = await stat(input);
  if (info.isFile() && /\.kicad_mod$/i.test(input)) return (await runFile(input, output)) ? 0 : 1;
  if (!info.isDirectory()) throw new Error('Expected a .kicad_mod file or directory: ' + input);
  const entries = await readdir(input, { withFileTypes: true });
  const files = entries.filter(e => e.isFile() && /\.kicad_mod$/i.test(e.name)).map(e => e.name).sort();
  await mkdir(output, { recursive: true });
  let successes = 0;
  for (const name of files) {
    const ok = await runFile(path.join(input, name), path.join(output, name.replace(/\.kicad_mod$/i, '.fpt')));
    if (ok) successes++;
  }
  console.log(files.length + ' matched, ' + successes + ' succeeded, ' + (files.length - successes) + ' failed');
  return successes === files.length ? 0 : 1;
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
