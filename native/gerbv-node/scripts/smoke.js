#!/usr/bin/env node
/** 最小冒烟：画一条线并导出 RS-274X。 */
"use strict";

const gerbv = require("../index.js");
const img = gerbv.createImage();
gerbv.addLine(img, 0, 0, 0.5, 0, 0.01);
const buf = gerbv.exportRs274x(img);
if (!buf || buf.length < 32) {
  console.error("export too small", buf && buf.length);
  process.exit(1);
}
const text = buf.toString("utf8");
if (!text.includes("%MOIN*%") && !text.includes("MOIN")) {
  console.error("unexpected gerber header");
  process.exit(2);
}
console.log(
  "smoke ok backend=",
  gerbv.backend,
  "path=",
  gerbv.__addonPath,
  "bytes=",
  buf.length
);
