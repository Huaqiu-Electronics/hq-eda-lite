/**
 * 从 HQSch scene 查询纸面管脚热点与导线端点（mil，Y 向下）。
 */
import { loadHqschScene } from "./fromHqsch";
import type { SchPageDto, SchPinRow, SchSceneDoc } from "./types";

export type SchPinQuery = {
  page?: string;
  /** 位号，如 U2 */
  ref?: string;
  /** 脚号，如 5 / "5" */
  number?: string;
  /** 管脚名，如 VOUT / LV（大小写不敏感） */
  name?: string;
};

export type SchWireQuery = {
  page?: string;
  /** 网络名；空串匹配无名网 */
  net?: string;
};

export type SchPinInfo = {
  ref: string;
  number: string;
  name: string;
  type: string;
  /** 电气热点（出线端） */
  x: number;
  y: number;
  /** 管脚靠本体一侧 */
  x0: number;
  y0: number;
  /** 朝外方向（由 x0→hot） */
  side: "left" | "right" | "up" | "down";
  page: string;
  value?: string;
  pkg?: string;
};

export type SchWireSegInfo = {
  net: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  /** 两端点 */
  ends: [{ x: number; y: number }, { x: number; y: number }];
  page: string;
  bus?: boolean;
};

function pageMatches(page: SchPageDto, want?: string): boolean {
  const q = String(want || "").trim();
  if (!q) return true;
  const title = page.title || "";
  const nav = page.navTitle || "";
  const base = page.baseKey || "";
  if (title === q || nav === q || base === q) return true;
  // 允许只传 PAGE1 / SCHEMATIC1
  if (title.endsWith("/" + q) || title.startsWith(q + "/")) return true;
  if (base.endsWith("/" + q) || base.startsWith(q + "/")) return true;
  return title.includes(q) || nav.includes(q);
}

function pinSide(
  x0: number,
  y0: number,
  x: number,
  y: number
): "left" | "right" | "up" | "down" {
  const dx = x - x0;
  const dy = y - y0;
  if (Math.abs(dx) >= Math.abs(dy)) return dx < 0 ? "left" : "right";
  return dy < 0 ? "up" : "down";
}

function normNet(s: string | undefined): string {
  return String(s || "").trim();
}

/** 从已加载 scene 提取管脚。 */
export function listSchPinsFromScene(
  doc: SchSceneDoc,
  query: SchPinQuery = {}
): SchPinInfo[] {
  const refWant = String(query.ref || "").trim();
  const numWant = String(query.number || "").trim();
  const nameWant = String(query.name || "").trim().toLowerCase();
  const out: SchPinInfo[] = [];
  for (const page of doc.pages || []) {
    if (!pageMatches(page, query.page)) continue;
    for (const g of page.groups || []) {
      if (!g || g.kind !== "symbol" || !g.pins || !g.pins.length) continue;
      const ref = String(g.title || "").trim();
      if (refWant && ref !== refWant) continue;
      for (const pin of g.pins as SchPinRow[]) {
        if (!pin || pin.x == null || pin.y == null) continue;
        const number = String(pin.number || "").trim();
        const name = String(pin.name || "").trim();
        if (numWant && number !== numWant) continue;
        if (nameWant && name.toLowerCase() !== nameWant) continue;
        const x0 = pin.x0 != null ? pin.x0 : pin.x;
        const y0 = pin.y0 != null ? pin.y0 : pin.y;
        out.push({
          ref,
          number,
          name,
          type: String(pin.type || ""),
          x: pin.x,
          y: pin.y,
          x0,
          y0,
          side: pinSide(x0, y0, pin.x, pin.y),
          page: page.title,
          value: g.value,
          pkg: g.detail,
        });
      }
    }
  }
  return out;
}

/** 从已加载 scene 提取导线段（含两端点）。 */
export function listSchWiresFromScene(
  doc: SchSceneDoc,
  query: SchWireQuery = {}
): SchWireSegInfo[] {
  const netFilter = query.net !== undefined && query.net !== null;
  const netWant = normNet(query.net);
  const out: SchWireSegInfo[] = [];
  for (const page of doc.pages || []) {
    if (!pageMatches(page, query.page)) continue;
    for (const g of page.groups || []) {
      if (!g || g.kind !== "wire") continue;
      const cps = g.connPts || [];
      if (cps.length < 2) continue;
      const a = cps[0];
      const b = cps[1];
      if (!a || !b || a.x == null || a.y == null || b.x == null || b.y == null) continue;
      const net = normNet(g.title);
      if (netFilter && net !== netWant) continue;
      out.push({
        net,
        x1: a.x,
        y1: a.y,
        x2: b.x,
        y2: b.y,
        ends: [
          { x: a.x, y: a.y },
          { x: b.x, y: b.y },
        ],
        page: page.title,
        bus: g.detail === "bus",
      });
    }
  }
  return out;
}

export function listSchPins(
  absPath: string,
  query: SchPinQuery = {}
): SchPinInfo[] {
  return listSchPinsFromScene(loadHqschScene(absPath, { dark: false }), query);
}

export function listSchWires(
  absPath: string,
  query: SchWireQuery = {}
): SchWireSegInfo[] {
  return listSchWiresFromScene(loadHqschScene(absPath, { dark: false }), query);
}

/**
 * 在正交导线段上找距 (x,y) 最近的点（用于 T 接到已有线）。
 * 仅当投影落在段内（含端点）时命中。
 */
export function nearestPointOnSchWires(
  wires: SchWireSegInfo[],
  x: number,
  y: number
): { x: number; y: number; net: string; dist: number; seg: SchWireSegInfo } | null {
  let best: { x: number; y: number; net: string; dist: number; seg: SchWireSegInfo } | null =
    null;
  for (const seg of wires) {
    const ax = seg.x1;
    const ay = seg.y1;
    const bx = seg.x2;
    const by = seg.y2;
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    let px: number;
    let py: number;
    if (len2 < 1e-9) {
      px = ax;
      py = ay;
    } else {
      let t = ((x - ax) * dx + (y - ay) * dy) / len2;
      t = Math.max(0, Math.min(1, t));
      px = ax + t * dx;
      py = ay + t * dy;
    }
    // 吸附到正交格：水平/竖直段上保持共线
    if (Math.abs(dx) < 1e-6) px = ax;
    if (Math.abs(dy) < 1e-6) py = ay;
    const dist = Math.hypot(x - px, y - py);
    if (!best || dist < best.dist) {
      best = { x: px, y: py, net: seg.net, dist, seg };
    }
  }
  return best;
}
