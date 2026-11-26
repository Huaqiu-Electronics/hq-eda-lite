/**
 * STEP BLOB 解包（对齐 Go pcbview.UnwrapStepBlob）。
 */
"use strict";

const zlib = require("zlib");

const STEP_ZIP_PREFIX = "PCBSTEPZIP:";

/**
 * @param {Buffer} zipBytes
 * @returns {Buffer}
 */
function unzipFirstStep(zipBytes) {
  let offset = 0;
  /** @type {{name:string, method:number, compSize:number, dataStart:number}[]} */
  const files = [];
  while (offset + 30 <= zipBytes.length) {
    if (zipBytes.readUInt32LE(offset) !== 0x04034b50) break;
    const method = zipBytes.readUInt16LE(offset + 8);
    const compSize = zipBytes.readUInt32LE(offset + 18);
    const nameLen = zipBytes.readUInt16LE(offset + 26);
    const extraLen = zipBytes.readUInt16LE(offset + 28);
    const nameStart = offset + 30;
    const name = zipBytes.slice(nameStart, nameStart + nameLen).toString("utf8");
    const dataStart = nameStart + nameLen + extraLen;
    files.push({ name, method, compSize, dataStart });
    offset = dataStart + compSize;
  }
  if (!files.length) throw new Error("zip has no files");
  let best = files.find((f) => {
    const n = f.name.toLowerCase();
    return n.endsWith(".step") || n.endsWith(".stp") || n.includes("step");
  });
  if (!best) best = files[0];
  const raw = zipBytes.slice(best.dataStart, best.dataStart + best.compSize);
  if (best.method === 0) return Buffer.from(raw);
  if (best.method === 8) return zlib.inflateRawSync(raw);
  throw new Error("unsupported zip method " + best.method);
}

/**
 * @param {Buffer} blob
 * @returns {Buffer}
 */
function unwrapStepBlob(blob) {
  if (!blob || blob.length < 32) throw new Error("step blob too small");
  if (blob[0] === 0x50 && blob[1] === 0x4b && blob[2] === 0x03 && blob[3] === 0x04) {
    return unzipFirstStep(blob);
  }
  const asStr = blob.toString("utf8");
  if (asStr.startsWith(STEP_ZIP_PREFIX)) {
    const raw = Buffer.from(asStr.slice(STEP_ZIP_PREFIX.length), "base64");
    return unzipFirstStep(raw);
  }
  return Buffer.from(blob);
}

/**
 * @param {import('../../orm/load').ProjectTables} proj
 * @param {string|number} comDefId
 * @returns {Buffer}
 */
function readStepFromProject(proj, comDefId) {
  const blob = proj.stepBlob(comDefId);
  if (!blob) throw new Error("no step blob for def=" + comDefId);
  return unwrapStepBlob(blob);
}

module.exports = { unwrapStepBlob, readStepFromProject };
