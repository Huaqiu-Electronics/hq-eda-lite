import { readFile, open, stat, rename, unlink, realpath } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { convertFootprint } from './convert.js';

function fileError(code, message) {
  return Object.assign(new Error(message), { code });
}

function isSameFile(a, b) {
  return a.dev === b.dev && a.ino === b.ino;
}

export async function convertFile(inputPath, outputPath) {
  const absInput = path.resolve(inputPath);
  const absOutput = path.resolve(outputPath);
  const realInput = await realpath(absInput);
  const realOutput = absOutput;

  const inputStat = await stat(realInput, { bigint: true });
  if (inputStat.isDirectory()) {
    throw fileError('EISDIR', `Input path is a directory: ${realInput}`);
  }

  let outputStat;
  try {
    outputStat = await stat(realOutput, { bigint: true });
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }

  if (outputStat) {
    if (outputStat.isDirectory()) {
      throw fileError('EISDIR', `Output path is a directory: ${realOutput}`);
    }
    if (isSameFile(inputStat, outputStat)) {
      throw fileError('ESAME', `Input and output refer to the same file: ${realInput}`);
    }
  }

  if (realInput === realOutput) {
    throw fileError('ESAME', `Input and output paths are identical: ${realInput}`);
  }

  const outputDir = path.dirname(absOutput);
  const dirStat = await stat(outputDir, { bigint: true });
  if (!dirStat.isDirectory()) {
    throw fileError('ENOTDIR', `Output parent is not a directory: ${outputDir}`);
  }

  const bytes = await readFile(realInput);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const text = decoder.decode(bytes);

  const result = convertFootprint(text);

  const tmpName = `.${path.basename(absOutput)}.${randomUUID()}.tmp`;
  const tmpPath = path.join(outputDir, tmpName);

  let created = false;
  let handle;
  try {
    handle = await open(tmpPath, 'wx');
    created = true;
    await handle.writeFile(result.xml, 'utf8');
    await handle.close();
    handle = undefined;
    await rename(tmpPath, absOutput);
  } catch (err) {
    if (handle) {
      try { await handle.close(); } catch (_) { /* ignore */ }
    }
    if (created) {
      try { await unlink(tmpPath); } catch (_) { /* ignore */ }
    }
    throw err;
  }

  return { outputPath: absOutput, warnings: result.warnings };
}
