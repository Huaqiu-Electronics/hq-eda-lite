/**
 * 插件白名单与静态下发（对齐 Interop/PcbWeb/plugins.go）。
 */
import fs from "fs";
import path from "path";
import { liteRoot } from "../infra/paths";

/**
 * @param {string} dir
 * @returns {boolean}
 */
function pluginHasAot(dir) {
  try {
    return fs.statSync(path.join(dir, "hqpcb_qml_dialog")).isDirectory();
  } catch (_) {
    return false;
  }
}

/**
 * @param {string} dir
 * @returns {string}
 */
function jsPluginEntry(dir) {
  const hasAot = pluginHasAot(dir);
  if (hasAot && fs.existsSync(path.join(dir, "main.bundle.js"))) {
    return "main.bundle.js";
  }
  if (fs.existsSync(path.join(dir, "main.js"))) return "main.js";
  if (fs.existsSync(path.join(dir, "main.bundle.js"))) return "main.bundle.js";
  return "";
}

/**
 * @param {string} root
 * @param {string[]} candsRel
 * @returns {string}
 */
function firstJsPluginDir(root, candsRel) {
  for (const rel of candsRel) {
    const dir = path.join(root, ...rel.split("/"));
    if (jsPluginEntry(dir)) return dir;
  }
  return "";
}

/**
 * @param {object} p
 * @param {string} dir
 */
function fillAotMeta(p, dir) {
  if (!pluginHasAot(dir)) return;
  p.aot = true;
  p.aotRoot = "hqpcb_qml_dialog";
}

/**
 * @param {string} root
 * @returns {Array<{id:string,name:string,dir:string,entry:string,runtime:string,jco:boolean,aot:boolean,aotRoot?:string}>}
 */
function knownPlugins(root) {
  if (!root) return [];
  /** @type {any[]} */
  const out = [];

  const rulerDir = path.join(root, "PCB", "Ruler");
  try {
    if (fs.statSync(rulerDir).isDirectory()) {
      const jco = fs.existsSync(path.join(rulerDir, "jco", "plugin.wasip2.js"));
      const w1 = fs.existsSync(path.join(rulerDir, "plugin.wasm"));
      const hqml = fs.existsSync(path.join(rulerDir, "pages", "ruler", "ruler.hqml"));
      if (jco || w1 || hqml) {
        let entry = "plugin.yaml";
        if (w1) entry = "plugin.wasm";
        else if (jco) entry = "jco/plugin.wasip2.js";
        out.push({
          id: "builtin.ruler",
          name: "Ruler",
          dir: rulerDir,
          entry,
          runtime: "go_wasm",
          jco,
          aot: false,
        });
      }
    }
  } catch (_) {}

  const left = firstJsPluginDir(root, ["PCB/LeftPanelDemo", "LeftPanelDemo"]);
  if (left) {
    const ent = {
      id: "sample.leftpanel.demo",
      name: "Layer",
      dir: left,
      entry: jsPluginEntry(left),
      runtime: "javascript",
      jco: false,
      aot: false,
    };
    fillAotMeta(ent, left);
    out.push(ent);
  }

  const property = path.join(root, "PCB", "Property");
  {
    const entry = jsPluginEntry(property);
    if (entry) {
      const ent = {
        id: "builtin.property",
        name: "Property",
        dir: property,
        entry,
        runtime: "javascript",
        jco: false,
        aot: false,
      };
      fillAotMeta(ent, property);
      out.push(ent);
    }
  }

  // ObjectBrowser 与 LeftPanel 一样由 Lite 随包提供源码、页面与图标。
  const objectBrowser = firstJsPluginDir(root, ["PCB/ObjectBrowser", "ObjectBrowser"]);
  if (objectBrowser) {
    const ent = {
      id: "builtin.object_browser",
      name: "Object Browser",
      dir: objectBrowser,
      entry: jsPluginEntry(objectBrowser),
      runtime: "javascript",
      jco: false,
      aot: false,
    };
    fillAotMeta(ent, objectBrowser);
    out.push(ent);
  }

  const layerStack = firstJsPluginDir(root, ["PCB/LayerStack", "LayerStack"]);
  if (layerStack) {
    const ent = {
      id: "builtin.layer_stack",
      name: "Layer Stack",
      dir: layerStack,
      entry: jsPluginEntry(layerStack),
      runtime: "javascript",
      jco: false,
      aot: false,
    };
    fillAotMeta(ent, layerStack);
    out.push(ent);
  }

  const constraints = firstJsPluginDir(root, ["PCB/ConstraintsDemo", "ConstraintsDemo"]);
  if (constraints) {
    const ent = {
      id: "sample.constraints.demo",
      name: "Constraints",
      dir: constraints,
      entry: jsPluginEntry(constraints),
      runtime: "javascript",
      jco: false,
      aot: false,
    };
    fillAotMeta(ent, constraints);
    out.push(ent);
  }

  // V5 的同名插件需要 Qt 宿主，WebView 固定加载随 Lite 发布的适配入口。
  const areaFigure = firstJsPluginDir(path.join(liteRoot(), "plugins"), ["PCB/AreaFigure"]);
  if (areaFigure) {
    out.push({
      id: "builtin.area_figure",
      name: "Copper Repour",
      dir: areaFigure,
      entry: jsPluginEntry(areaFigure),
      runtime: "javascript",
      jco: false,
      aot: false,
    });
  }

  const schLeft = firstJsPluginDir(root, ["Sch/LeftPanel", "LeftPanel"]);
  if (schLeft) {
    const ent = {
      id: "builtin.sch.leftpanel",
      name: "SchLeftPanel",
      dir: schLeft,
      entry: jsPluginEntry(schLeft),
      runtime: "javascript",
      jco: false,
      aot: false,
    };
    fillAotMeta(ent, schLeft);
    out.push(ent);
  }

  const schProperty = firstJsPluginDir(root, ["Sch/Property"]);
  if (schProperty) {
    const ent = {
      id: "builtin.sch.property",
      name: "SchProperty",
      dir: schProperty,
      entry: jsPluginEntry(schProperty),
      runtime: "javascript",
      jco: false,
      aot: false,
    };
    fillAotMeta(ent, schProperty);
    out.push(ent);
  }

  return out;
}

/**
 * @param {string} lowerRel
 * @param {import('http').ServerResponse} res
 */
function setPluginContentType(lowerRel, res) {
  if (lowerRel.endsWith(".wasm")) {
    res.setHeader("Content-Type", "application/wasm");
  } else if (lowerRel.endsWith(".mjs") || lowerRel.endsWith(".js")) {
    res.setHeader("Content-Type", "text/javascript; charset=utf-8");
  } else if (
    lowerRel.endsWith(".hqml") ||
    lowerRel.endsWith(".hqs") ||
    lowerRel.endsWith(".hqss") ||
    lowerRel.endsWith(".yaml") ||
    lowerRel.endsWith(".yml") ||
    lowerRel.endsWith(".qml")
  ) {
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
  } else if (lowerRel.endsWith(".json")) {
    res.setHeader("Content-Type", "application/json; charset=utf-8");
  } else if (lowerRel.endsWith(".png")) {
    res.setHeader("Content-Type", "image/png");
  } else if (lowerRel.endsWith(".svg")) {
    res.setHeader("Content-Type", "image/svg+xml");
  }
}

export { knownPlugins, setPluginContentType };
