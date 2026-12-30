/**
 * @file drcReport.js
 * @brief 新版 DRC 报告聚合、sweep 空间索引候选对生成、scope 配对后过滤与稳定违例 ID。
 */

"use strict";

const { createHash } = require("node:crypto");
const { MM } = require("./drcBoard");
const { catalog } = require("./drcCatalog");
const { shapeDistance, inPoly } = require("./drcGeometry");
const { sweep } = require("./drcSweep");

const symbols = {
  Track: "TR",
  Pin: "PD",
  Via: "PK",
  Hole: "HL",
  Copper: "CP",
  Component: "CM",
  Board: "BO",
  Cavity: "CA",
  Cutout: "CT",
  Keepout: "KO",
  Height: "HA",
  "Route Keepin": "KI",
  "Footprint Keepin": "KI",
  Text: "TX",
  Silk: "SL",
  Paste: "PS",
  Solder: "SD",
};

const name = (a) => a.kind + ":" + a.id;
const key = (a) => name(a) + (["Copper", "Cutout"].includes(a.kind) ? ":" + a.owner : "");
const center = (a) => ({ x: (a.minX + a.maxX) / 2, y: (a.minY + a.maxY) / 2 });
const format = (n) => (n == null ? "" : n.toFixed(4));
const common = (a, b) => a.layers.find((l) => b.layers.includes(l));

const MAX_RULE_ISSUES = 200_000;

class RuleLimitError extends Error {
  constructor(message, kind) {
    super(message);
    this.name = "RuleLimitError";
    this.status = 409;
    this.kind = kind;
  }
}

const onLimit = () => {
  throw new RuleLimitError("DRC 候选对象对超过安全上限，已截断，统计数为下限", "pairs");
};

/** 复用高效精确空间索引 sweep 生成候选对象对，保持原顺序与去重语义。 */
function* pairs(items, marginMm, pairKey = key) {
  yield* sweep(items, marginMm * MM, pairKey, onLimit);
}

/** 实心多边形内距离为 0；keepin/环宽检查需要量边界距离并用包含测试决定正负号。 */
function insideGap(a, area) {
  const p = area.shape.parts[0];
  if (p.t === "cap") {
    const q = a.shape.parts[0];
    const dx = q.ax - p.ax;
    const dy = q.ay - p.ay;
    const d = Math.hypot(dx, dy);
    const ux = d ? dx / d : 1;
    const uy = d ? dy / d : 0;
    return {
      d: p.r - d - q.r,
      ax: q.ax + ux * q.r,
      ay: q.ay + uy * q.r,
      bx: p.ax + ux * p.r,
      by: p.ay + uy * p.r,
    };
  }
  const edges = (p.boundaryEdges ??= [...p.rings, ...p.holes].flatMap((r) =>
    r.map((v, i) => {
      const end = r[(i + 1) % r.length];
      return { t: "cap", ax: v.x, ay: v.y, bx: end.x, by: end.y, r: 0 };
    }),
  ));
  const gap = shapeDistance(a.shape, { parts: edges });
  const inside = a.shape.parts.every((part) => {
    if (part.t === "cap") {
      return inPoly(part.ax, part.ay, p) && inPoly(part.bx, part.by, p);
    }
    if (part.t === "arc") {
      for (const ang of [part.start, part.start + part.sweep / 2, part.start + part.sweep]) {
        const px = part.cx + part.radius * Math.cos(ang);
        const py = part.cy + part.radius * Math.sin(ang);
        if (!inPoly(px, py, p)) return false;
      }
      return true;
    }
    return part.rings.every((r) => r.every((v) => inPoly(v.x, v.y, p)));
  });
  return { ...gap, d: inside ? gap.d : -gap.d };
}

class Report {
  constructor(board, plan, id) {
    this.board = board;
    this.plan = plan;
    this.id = id;
    this.problems = new Set();
    this.seen = new Set();
    this.rows = [];
    this.ignored = 0;
    this.checked = 0;
    this.unlisted = 0;
    this.partial = false;
    this.truncated = false;
  }

  get options() {
    return this.plan.params[this.id] || {};
  }

  warn(reason) {
    this.problems.add(reason);
  }

  /** 判断单个对象是否命中 scope 的网络/位号过滤条件。 */
  matchesNetOrRef(item) {
    const scope = this.plan.scope;
    if (!scope || (!scope.hasNetFilter && !scope.hasRefFilter)) return true;
    if (scope.hasNetFilter) {
      const idMatch = scope.netIds.size > 0 && scope.netIds.has(String(item.net));
      const netName = String(this.board.names.get(item.net) || "");
      const nameMatch = scope.netNames.size > 0 && scope.netNames.has(netName.toLowerCase());
      const patMatch = scope.netPatterns.length > 0 && scope.netPatterns.some((re) => re.test(netName));
      if (!idMatch && !nameMatch && !patMatch) return false;
    }
    if (scope.hasRefFilter) {
      const ref = String(item.ref || "");
      if (!scope.refDesPatterns.some((re) => re.test(ref))) return false;
    }
    return true;
  }

  /** 判断单个层号是否命中 scope 层过滤。 */
  matchesLayerId(layerId) {
    const scope = this.plan.scope;
    if (!scope || !scope.hasLayerFilter) return true;
    if (layerId == null) return false;
    if (scope.layers.size > 0 && scope.layers.has(layerId)) return true;
    if (scope.layerNames.size > 0) {
      const lname = String(this.board.layers.get(layerId) || "").toLowerCase();
      if (lname && scope.layerNames.has(lname)) return true;
      const aliases = this.board.layerAliases?.get(layerId);
      if (aliases) {
        for (const alias of aliases) {
          if (scope.layerNames.has(String(alias).toLowerCase())) return true;
        }
      }
    }
    return false;
  }

  matchesItem(item) {
    const scope = this.plan.scope;
    if (scope?.hasLayerFilter && !item.layers.some((l) => this.matchesLayerId(l))) return false;
    return this.matchesNetOrRef(item);
  }

  row(a, b, actual, required, op, gap, detail, layerId) {
    const first = center(a);
    const last = b ? center(b) : first;
    const ax = (gap?.ax ?? first.x) / MM;
    const ay = (gap?.ay ?? first.y) / MM;
    const bx = (gap?.bx ?? last.x) / MM;
    const by = (gap?.by ?? last.y) / MM;
    const ratio = required ? Math.abs((actual - required) / required) * 100 : Infinity;
    const [low, high] = this.plan.levels;
    const level = ratio <= low + 1e-9 ? 3 : ratio <= high + 1e-9 ? 2 : 1;
    const pointA = "(" + format(ax) + "," + format(ay) + ")";
    const pointB = "(" + format(bx) + "," + format(by) + ")";
    const ids = b ? [key(a), key(b)].sort() : [key(a)];
    const id = createHash("sha256")
      .update(JSON.stringify([this.id, ids, detail, op, required]))
      .digest("hex")
      .slice(0, 24);
    const bounds = (v) => [v.minX / MM, v.minY / MM, v.maxX / MM, v.maxY / MM];
    const highlight = [a, b]
      .filter(
        (v) =>
          v &&
          !["Keepout", "Route Keepin", "Footprint Keepin", "Board", "Cavity", "Height", "Cutout"].includes(
            v.kind,
          ),
      )
      .map(bounds);
    return {
      id,
      highlight,
      ruleId: this.id,
      type: [catalog[this.id].name, detail].filter(Boolean).join(" "),
      object: b ? name(a) + " / " + name(b) : name(a),
      objectIdA: a.id,
      objectIdB: b?.id || "",
      objectTypeA: a.kind,
      objectTypeB: b?.kind || "",
      netA: this.board.names.get(a.net) || "",
      netB: b ? this.board.names.get(b.net) || "" : "",
      refDesA: a.ref,
      refDesB: b?.ref || "",
      layerId,
      layer: this.board.layers.get(layerId) || String(layerId ?? ""),
      actualValue: format(actual),
      ruleValue: format(required),
      operator: op,
      level,
      status: "Unmodified",
      ax,
      ay,
      bx,
      by,
      pointA,
      pointB,
      coordinate: b ? pointA + "-" + pointB : pointA,
      mark:
        gap && b
          ? { label: (symbols[a.kind] || a.kind) + "-" + (symbols[b.kind] || b.kind), x: (ax + bx) / 2, y: (ay + by) / 2 }
          : null,
    };
  }

  issue(a, b, actual, required, op = "", gap, detail = "") {
    const scope = this.plan.scope;
    const { reviewed } = this.plan;
    if (scope?.hasLayerFilter) {
      const aOk = a.layers.some((l) => this.matchesLayerId(l));
      const bOk = b ? b.layers.some((l) => this.matchesLayerId(l)) : false;
      if (!aOk && !bOk) return;
      if (b && common(a, b) != null && (!aOk || !bOk)) return;
    }
    if (scope?.hasNetFilter || scope?.hasRefFilter) {
      if (!this.matchesNetOrRef(a) && (!b || !this.matchesNetOrRef(b))) return;
    }
    const matchedLayer = scope?.hasLayerFilter
      ? a.layers.find((l) => this.matchesLayerId(l)) ?? (b && b.layers.find((l) => this.matchesLayerId(l)))
      : undefined;
    const layerId = matchedLayer ?? (b && common(a, b)) ?? a.layers[0];
    if (
      (actual != null && !Number.isFinite(actual)) ||
      (gap && ![gap.ax, gap.ay, gap.bx, gap.by].every(Number.isFinite))
    ) {
      this.warn("存在无法量测的几何对象");
      return;
    }
    if (this.uniquePairs && this.rows.length >= this.plan.limit) {
      this.unlisted++;
      return;
    }
    const row = this.row(a, b, actual, required, op, gap, detail, layerId);
    const x = (row.ax + row.bx) / 2;
    const y = (row.ay + row.by) / 2;
    const bbox = scope?.bbox;
    if (bbox && (x < bbox[0] || y < bbox[1] || x > bbox[2] || y > bbox[3])) return;
    if (this.seen.has(row.id)) return;
    if (this.seen.size >= MAX_RULE_ISSUES) {
      const msg = `单项违例数超过安全上限(${MAX_RULE_ISSUES})，已截断，统计数为下限`;
      this.partial = true;
      this.truncated = true;
      this.warn(msg);
      throw new RuleLimitError(msg, "issues");
    }
    this.seen.add(row.id);
    if (reviewed.has(row.id)) {
      this.ignored++;
      return;
    }
    if (this.rows.length < this.plan.limit) this.rows.push(row);
  }

  spacing(a, b, min, inside = false) {
    if (!(min >= 0)) {
      this.warn("缺少间距约束，可指定 minMm");
      return;
    }
    this.checked++;
    const gap = inside ? insideGap(a, b) : shapeDistance(a.shape, b.shape, min * MM);
    if (gap.d < min * MM - 1e-6 || (gap.d === 0 && min === 0)) {
      this.issue(a, b, gap.d / MM, min, min ? "≥" : ">", gap);
    }
  }
}

module.exports = { Report, common, pairs, insideGap, MAX_RULE_ISSUES, RuleLimitError };
