/**
 * lite ORM 对外入口（codec + generated + load）。
 */
"use strict";

const codec = require("./codec/plainText");
const generated = require("./generated");
const { loadHqpcbx, openHqpcb, loadProject } = require("./load");

module.exports = {
  ...codec,
  ...generated,
  loadHqpcbx,
  openHqpcb,
  loadProject,
};
