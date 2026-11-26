/**
 * .hqpcbx 文本编辑：追加走线（trace_path + trace_segment + object_node）并写回。
 */
"use strict";

const fs = require("fs");
const path = require("path");
const { splitPipe, parseColumnSpec } = require("../../orm/codec/plainText");

const TABLE_TRACE_PATH = 28;
const TABLE_TRACE_SEG = 31;
const TABLE_OBJECT_NODE = 18;
const MM_TO_DBU = 1e6;

/**
 * @param {number} tableType
 * @param {number} local
 * @returns {string}
 */
function typedId(tableType, local) {
  return String((BigInt(tableType) << 48n) | BigInt(local));
}

/**
 * @param {string|number} id
 * @param {number} tableType
 * @returns {number}
 */
function localOf(id, tableType) {
  try {
    const n = BigInt(String(id));
    if (Number(n >> 48n) !== tableType) return 0;
    return Number(n & ((1n << 48n) - 1n));
  } catch (_) {
    return 0;
  }
}

/**
 * @param {number} mm
 * @returns {number}
 */
function toDbu(mm) {
  return Math.round(Number(mm) * MM_TO_DBU);
}

/**
 * @param {string} text
 * @returns {{tables:Map<string,{header:string,rows:string[]}>, order:string[], prefix:string[], suffix:string[]}}
 */
function parseSections(text) {
  /** @type {Map<string,{header:string,rows:string[]}>} */
  const tables = new Map();
  /** @type {string[]} */
  const order = [];
  /** @type {string[]} */
  const prefix = [];
  /** @type {string[]} */
  const suffix = [];
  let cur = null;
  let seenTable = false;
  for (const raw of String(text || "").split(/\r?\n/)) {
    if (raw.startsWith("begin:")) {
      seenTable = true;
      const name = (splitPipe(raw.slice(6))[0] || "").trim();
      cur = { header: raw, rows: [] };
      if (!tables.has(name)) order.push(name);
      tables.set(name, cur);
      continue;
    }
    if (raw.startsWith("end:")) {
      cur = null;
      continue;
    }
    if (!seenTable) {
      prefix.push(raw);
      continue;
    }
    if (raw.startsWith("file:finish")) {
      suffix.push(raw);
      continue;
    }
    if (cur) cur.rows.push(raw);
    else if (suffix.length || raw.startsWith("file:")) suffix.push(raw);
  }
  if (!suffix.some((l) => l.startsWith("file:finish"))) suffix.push("file:finish");
  return { tables, order, prefix, suffix };
}

/**
 * @param {{tables:Map<string,{header:string,rows:string[]}>, order:string[], prefix:string[], suffix:string[]}} doc
 * @returns {string}
 */
function serializeSections(doc) {
  const lines = [...doc.prefix];
  for (const name of doc.order) {
    const t = doc.tables.get(name);
    if (!t) continue;
    lines.push(t.header);
    for (const r of t.rows) lines.push(r);
    lines.push("end:" + name);
  }
  for (const s of doc.suffix) {
    if (s.startsWith("file:finish")) continue;
    lines.push(s);
  }
  lines.push("file:finish");
  return lines.join("\n") + "\n";
}

/**
 * @param {{header:string,rows:string[]}|undefined} table
 * @param {number} tableType
 * @returns {number}
 */
function nextLocal(table, tableType) {
  let max = 0;
  if (!table) return 1;
  const cols = splitPipe(table.header.slice(6))
    .slice(1)
    .map(parseColumnSpec)
    .filter(Boolean);
  const idIdx = cols.findIndex((c) => c.name === "id");
  for (const row of table.rows) {
    if (!row || row.startsWith("begin:") || row.startsWith("end:")) continue;
    const fields = splitPipe(row);
    const id = idIdx >= 0 ? fields[idIdx] : fields[0];
    const loc = localOf(id, tableType);
    if (loc > max) max = loc;
  }
  return max + 1;
}

/**
 * @param {{header:string,rows:string[]}|undefined} table
 * @returns {number}
 */
function nextObjectNodeLocal(table) {
  return nextLocal(table, TABLE_OBJECT_NODE);
}

/**
 * 校验 45° 角锁：水平 / 竖直 / 等轴对角。
 * @param {number} x1
 * @param {number} y1
 * @param {number} x2
 * @param {number} y2
 */
function assertAngle45(x1, y1, x2, y2) {
  const dx = Math.abs(x2 - x1);
  const dy = Math.abs(y2 - y1);
  if (dx === 0 && dy === 0) throw new Error("zero-length track");
  if (dx === 0 || dy === 0) return;
  if (dx === dy) return;
  throw new Error("track must be H/V/45° (got dx=" + dx + " dy=" + dy + " dbu)");
}

/**
 * @param {string} filePath
 * @param {{
 *   x1:number,y1:number,x2:number,y2:number,
 *   width?:number, layer?:number, net?:string, netId?:number
 * }} track  坐标/线宽单位 mm
 * @returns {{pathId:string,segmentId:string,net:string,layer:number,widthMm:number}}
 */
function addTrackToHqpcbx(filePath, track) {
  const abs = path.resolve(filePath);
  if (path.extname(abs).toLowerCase() !== ".hqpcbx") {
    throw new Error("add track only supports .hqpcbx");
  }
  const text = fs.readFileSync(abs, "utf8");
  const doc = parseSections(text);

  const x1 = toDbu(track.x1);
  const y1 = toDbu(track.y1);
  const x2 = toDbu(track.x2);
  const y2 = toDbu(track.y2);
  assertAngle45(x1, y1, x2, y2);

  const widthMm = track.width != null ? Number(track.width) : 0.25;
  const width = toDbu(widthMm);
  const layer = track.layer != null ? track.layer | 0 : 0;
  const netId = track.netId != null ? track.netId | 0 : 1;
  const net = String(track.net || "GND");

  let pathTable = doc.tables.get("trace_path");
  let segTable = doc.tables.get("trace_segment");
  let nodeTable = doc.tables.get("object_node");
  if (!pathTable || !segTable || !nodeTable) {
    throw new Error("hqpcbx missing trace_path / trace_segment / object_node");
  }

  const pathLocal = nextLocal(pathTable, TABLE_TRACE_PATH);
  const segLocal = nextLocal(segTable, TABLE_TRACE_SEG);
  const nodeLocal = nextObjectNodeLocal(nodeTable);
  const pathId = typedId(TABLE_TRACE_PATH, pathLocal);
  const segId = typedId(TABLE_TRACE_SEG, segLocal);
  const nodePathId = typedId(TABLE_OBJECT_NODE, nodeLocal);
  const nodeSegId = typedId(TABLE_OBJECT_NODE, nodeLocal + 1);

  // layer 顶层 0 可省略为空字段（与样例一致）
  const layerField = layer === 0 ? "" : String(layer);
  const pathRow = [
    pathId,
    String(netId),
    "",
    layerField,
    String(width),
    "",
    "",
    "",
    "",
    "1",
    String(x1),
    String(y1),
    String(x2),
    String(y2),
  ].join("|");
  const segRow = [
    segId,
    layerField,
    "",
    "1",
    String(x1),
    String(y1),
    String(x2),
    String(y2),
    String(width),
    "",
    "",
    "",
    "",
    JSON.stringify({ net, netId }),
  ].join("|");
  const sortBase = nodeTable.rows.length + 1;
  const nodePathRow = [nodePathId, pathId, "", String(sortBase)].join("|");
  const nodeSegRow = [nodeSegId, segId, nodePathId, String(sortBase + 1)].join("|");

  pathTable.rows.push(pathRow);
  segTable.rows.push(segRow);
  nodeTable.rows.push(nodePathRow, nodeSegRow);

  fs.writeFileSync(abs, serializeSections(doc), "utf8");
  return {
    pathId,
    segmentId: segId,
    net,
    layer,
    widthMm,
    x1: track.x1,
    y1: track.y1,
    x2: track.x2,
    y2: track.y2,
  };
}

/**
 * 保存：目前编辑直接写盘；本函数用于显式 save / save-as。
 * @param {string} srcPath
 * @param {string} [destPath]
 * @returns {{path:string, bytes:number}}
 */
function saveHqpcbx(srcPath, destPath) {
  const src = path.resolve(srcPath);
  const dest = path.resolve(destPath || src);
  if (path.extname(src).toLowerCase() !== ".hqpcbx") {
    throw new Error("save only supports .hqpcbx");
  }
  if (dest !== src) {
    fs.copyFileSync(src, dest);
  } else {
    // 触碰 mtime，确认可读
    const st = fs.statSync(src);
    fs.utimesSync(src, st.atime, new Date());
  }
  return { path: dest, bytes: fs.statSync(dest).size };
}

module.exports = {
  addTrackToHqpcbx,
  saveHqpcbx,
  typedId,
  toDbu,
  TABLE_TRACE_PATH,
  TABLE_TRACE_SEG,
};
