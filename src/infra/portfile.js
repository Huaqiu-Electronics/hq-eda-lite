/**
 * 与 Go hqpcb-web 同契约的 port-file 发现记录。
 */
"use strict";

const fs = require("fs");
const path = require("path");

/**
 * @param {string} filePath
 * @param {{port:number,pid:number,url:string,startedAt?:string,mode?:string}} st
 */
function writePortFile(filePath, st) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const body = {
    port: st.port | 0,
    pid: st.pid | 0,
    url: String(st.url || ""),
    startedAt: st.startedAt || new Date().toISOString(),
    mode: st.mode || "process",
  };
  const tmp = filePath + ".tmp." + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(body, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, filePath);
}

/**
 * @param {string} filePath
 * @returns {{port:number,pid:number,url:string,startedAt?:string,mode?:string}|null}
 */
function readPortFile(filePath) {
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    return JSON.parse(raw);
  } catch (_) {
    return null;
  }
}

/**
 * @param {string} filePath
 * @param {number} pid
 */
function removePortFileIfOurs(filePath, pid) {
  const cur = readPortFile(filePath);
  if (cur && cur.pid === pid) {
    try {
      fs.unlinkSync(filePath);
    } catch (_) {}
  }
}

module.exports = { writePortFile, readPortFile, removePortFileIfOurs };
