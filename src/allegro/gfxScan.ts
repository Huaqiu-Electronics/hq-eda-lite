/** Allegro silk / assembly / dimension / keepout graphics.

 * 17.x TOP_OVERLAY (sample 02): PACKAGE F4 courtyards + F7 polarity marks.
 * Native16 / general (sample 03): AllegroGfxScan collectGfxPaths — PACKAGE/BOARD
 * silk + assembly + place_bound + BOARD dimension; first@+32 for 16.x.
 */

import { i32, readArcTriple, u32 } from "./buf.js";
import { makeSegLayout } from "./scanLayout.js";
import {
  emptyPt,
  type AllegroBoard,
  type AllegroComp,
  type AllegroGfx,
  type AllegroPt,
} from "./types.js";

const kShapeSize = 76;
const kSegSize = 44;
const kLineSize = 44;
const kTypeLine = 0x14;
const kTypeShape = 0x28;
const kClassBoard = 0x01;
// DRAWING(0x04)/NCDRILL(0x07) 整类灌进 FAB 会净增 XOR（笔宽/子集不对）；暂不接入。
const kClassPackage = 0x09;
const kClassPkgKeep = 0x0b;
const kClassRteKeep = 0x0f;
const kClassViaKeep = 0x13;
const kSubSilkTop = 0xf0;
const kSubSilkBot = 0xf1;
const kSubAutoTop = 0xf3;
const kSubAutoBot = 0xf4;
const kSubPkgSilkT = 0xf6;
const kSubPkgSilkB = 0xf7;
const kSubPkgAssyT = 0xfa;
const kSubPkgAssyB = 0xfb;
const kSubPkgBoundT = 0xfc;
const kSubPkgBoundB = 0xfd;
const kSubPkgBody = 0xed;
const kSubPkgAssyAlt = 0xee;
const kSubPkgExtra = 0xef;
const kSubPkgCourtyard = 0xf2;
/** Native16 PACKAGE soldermask openings (sample 03 SMT/SMB G36 regions). */
const kSubPkgMaskTop = 0xf4;
const kSubPkgMaskBot = 0xf3;
const kSubDimension = 0xf9;
const kSubBoardAssy = 0xee;
const kSubBoardOutline = 0xea;
const kSubDesignOutline = 0xfd;
const kShapeFirst16 = 32;
const kShapeFirst17 = 40;
const kLineFirstOff = 20;
const kFigParentOff = 12;
const kCloseEps = 5000;
const kWidthMin = 20;
const kWidthMax = 80000;
const kSilkWidthMaxMm = 2.0;
const kKeepWidthMaxMm = 5.0;
const kDefaultLineW = 0.15;
/** 装配 width=0 发丝线：金标常见 ~6 mil。 */
const kDefaultAssyW = 0.1524;
/** 金标 FAB 常见 C,.005 in（5 mil）；0.4 mm 过粗会把钻孔图例糊成实心块。 */
const kDimLineW = 0.127;
/** Cadence TOP_OVERLAY aperture 0.000984 in. */
const kSilkWidthMm = 0.000984 * 25.4;

type SegNode = {
  next: number;
  parent: number;
  sx: number;
  sy: number;
  ex: number;
  ey: number;
  width: number;
};

type Box = { minX: number; maxX: number; minY: number; maxY: number };

function artMm(mm: number): number {
  return (Math.round((mm / 25.4) * 1e6) / 1e6) * 25.4;
}

function rectPts(box: Box): AllegroPt[] {
  const sw = emptyPt();
  sw.xMm = box.minX;
  sw.yMm = box.minY;
  const nw = emptyPt();
  nw.xMm = box.minX;
  nw.yMm = box.maxY;
  const ne = emptyPt();
  ne.xMm = box.maxX;
  ne.yMm = box.maxY;
  const se = emptyPt();
  se.xMm = box.maxX;
  se.yMm = box.minY;
  return [sw, nw, ne, se];
}

function expand(box: Box, x: number, y: number): void {
  box.minX = Math.min(box.minX, x);
  box.maxX = Math.max(box.maxX, x);
  box.minY = Math.min(box.minY, y);
  box.maxY = Math.max(box.maxY, y);
}

function indexGfxSegs(data: Buffer, segLayout16: boolean): Map<number, SegNode> {
  const layout = makeSegLayout(segLayout16);
  const byKey = new Map<number, SegNode>();
  for (let i = 0; i + kSegSize <= data.length; i++) {
    const type = data[i]!;
    if (type !== 0x15 && type !== 0x16 && type !== 0x17) continue;
    const field = i + 4;
    const key = u32(data, field);
    if (!key || byKey.has(key)) continue;
    const sx = i32(data, field + layout.xyOff);
    const sy = i32(data, field + layout.xyOff + 4);
    const ex = i32(data, field + layout.xyOff + 8);
    const ey = i32(data, field + layout.xyOff + 12);
    if (sx === 0 && sy === 0 && ex === 0 && ey === 0) continue;
    byKey.set(key, {
      next: u32(data, field + 4),
      parent: u32(data, field + 8),
      sx,
      sy,
      ex,
      ey,
      width: i32(data, field + layout.widthOff),
    });
  }
  return byKey;
}

function resolveFirst(
  data: Buffer,
  shapeOff: number,
  shapeKey: number,
  byKey: Map<number, SegNode>,
  preferOff: number,
): number {
  const candidates = [preferOff, 20, 32, 36, 40, 28, 24, 44, 48, 16, 12];
  const tried = new Set<number>();
  for (const off of candidates) {
    if (tried.has(off)) continue;
    tried.add(off);
    if (shapeOff + off + 4 > data.length) continue;
    const first = u32(data, shapeOff + off);
    const node = byKey.get(first);
    if (node && node.parent === shapeKey) return first;
  }
  return 0;
}

function walkPath(
  first: number,
  shapeKey: number,
  byKey: Map<number, SegNode>,
): { xs: number[]; ys: number[]; width: number } | null {
  const xs: number[] = [];
  const ys: number[] = [];
  let width = 0;
  let key = first;
  const seen = new Set<number>();
  while (key && !seen.has(key)) {
    seen.add(key);
    const node = byKey.get(key);
    if (!node || node.parent !== shapeKey) break;
    if (!width && node.width) width = node.width;
    if (!xs.length) {
      xs.push(node.sx);
      ys.push(node.sy);
    } else {
      const lx = xs[xs.length - 1]!;
      const ly = ys[ys.length - 1]!;
      const d1 = Math.abs(node.sx - lx) + Math.abs(node.sy - ly);
      const d2 = Math.abs(node.ex - lx) + Math.abs(node.ey - ly);
      if (d2 < d1) {
        xs.push(node.sx);
        ys.push(node.sy);
        key = node.next;
        continue;
      }
    }
    xs.push(node.ex);
    ys.push(node.ey);
    key = node.next;
  }
  if (xs.length < 2 || xs.length !== ys.length) return null;
  return { xs, ys, width };
}

function isClosed(xs: number[], ys: number[]): boolean {
  if (xs.length < 3) return false;
  return (
    Math.abs(xs[0]! - xs[xs.length - 1]!) <= kCloseEps &&
    Math.abs(ys[0]! - ys[ys.length - 1]!) <= kCloseEps
  );
}

type PlaceWith = NonNullable<AllegroGfx["placeWith"]>;

type GfxKind = {
  use: NonNullable<AllegroGfx["use"]>;
  onBottom: boolean;
  widthMaxMm: number;
  checkOwner: boolean;
  placeWith?: PlaceWith;
  /** LINE 顶点必须与器件范围重叠，丢掉符号局部坐标。 */
  boardGate?: boolean;
};

/** LINE 后内嵌 ARC，或 SHAPE 头之后的整圆。端点重合才算整圆。 */
function readFullCircle(
  data: Buffer,
  at: number,
): { cx: number; cy: number; r: number; w: number } | null {
  if (at < 0 || at + 64 > data.length) return null;
  if (data[at] !== 0x01 || data[at + 1] !== 0) return null;
  const triple = readArcTriple(data, at + 40);
  if (!triple || !(triple.r > 0)) return null;
  const sx = i32(data, at + 24);
  const sy = i32(data, at + 28);
  const ex = i32(data, at + 32);
  const ey = i32(data, at + 36);
  if (Math.abs(sx - ex) + Math.abs(sy - ey) > 200) return null;
  return { cx: triple.x, cy: triple.y, r: triple.r, w: i32(data, at + 20) };
}

function xformMm(comp: AllegroComp, x: number, y: number): { x: number; y: number } {
  const flip = !!(comp.flipLocalX || comp.onBottom);
  const lx = flip ? -x : x;
  const ly = y;
  const th = ((comp.angleDeg || 0) * Math.PI) / 180;
  const c = Math.cos(th);
  const s = Math.sin(th);
  return { x: comp.xMm + c * lx - s * ly, y: comp.yMm + s * lx + c * ly };
}

/** 定义侧局部坐标：每个实例做一次放置。底面实例对调顶/底层。 */
function placeGfx(hosts: AllegroComp[] | null, gfx: AllegroGfx, board: AllegroBoard): AllegroGfx[] {
  if (!hosts) return [gfx];
  const placed: AllegroGfx[] = [];
  for (const comp of hosts) {
    const pts = gfx.pts.map((p) => {
      const q = xformMm(comp, p.xMm, p.yMm);
      return { ...p, xMm: q.x, yMm: q.y };
    });
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const p of pts) {
      minX = Math.min(minX, p.xMm);
      maxX = Math.max(maxX, p.xMm);
      minY = Math.min(minY, p.yMm);
      maxY = Math.max(maxY, p.yMm);
    }
    if (gfx.radiusMm && gfx.radiusMm > 0 && pts[0]) {
      minX = Math.min(minX, pts[0].xMm - gfx.radiusMm);
      maxX = Math.max(maxX, pts[0].xMm + gfx.radiusMm);
      minY = Math.min(minY, pts[0].yMm - gfx.radiusMm);
      maxY = Math.max(maxY, pts[0].yMm + gfx.radiusMm);
    }
    if (!overlapsComps(board, minX, minY, maxX, maxY)) continue;
    placed.push({
      ...gfx,
      pts,
      onBottom: comp.onBottom ? !gfx.onBottom : !!gfx.onBottom,
    });
  }
  return placed;
}

function overlapsComps(board: AllegroBoard, minX: number, minY: number, maxX: number, maxY: number): boolean {
  let cx0 = Infinity;
  let cy0 = Infinity;
  let cx1 = -Infinity;
  let cy1 = -Infinity;
  for (const comp of board.comps) {
    cx0 = Math.min(cx0, comp.xMm);
    cy0 = Math.min(cy0, comp.yMm);
    cx1 = Math.max(cx1, comp.xMm);
    cy1 = Math.max(cy1, comp.yMm);
  }
  if (!Number.isFinite(cx0)) return true;
  const m = 3;
  return maxX >= cx0 - m && minX <= cx1 + m && maxY >= cy0 - m && minY <= cy1 + m;
}

function classify(
  layerClass: number,
  subclass: number,
  figType: number,
  copperCount: number,
): GfxKind | null {
  if (layerClass === kClassPackage) {
    // Native16 样板 03：F7=丝印顶、F6=丝印底（与 17.x OVERLAY 的 F6/F7 相反）。
    // 整圆挂在 LINE 内嵌 ARC 上，拒 LINE 会整圈丢失（安装孔 Ø9.45 等）。
    if (subclass === kSubPkgSilkB) {
      return {
        use: "silk",
        onBottom: false,
        widthMaxMm: kSilkWidthMaxMm,
        checkOwner: true,
        placeWith: "side+all",
        boardGate: figType === kTypeLine,
      };
    }
    if (subclass === kSubPkgSilkT) {
      return {
        use: "silk",
        onBottom: true,
        widthMaxMm: kSilkWidthMaxMm,
        checkOwner: true,
        placeWith: "side+all",
        boardGate: figType === kTypeLine,
      };
    }
    // PACKAGE soldermask_top/bottom（样板 03 金标 SMT/SMB 自定义开窗；≠ 17.x OVERLAY F4 外框）。
    if (subclass === kSubPkgMaskTop) {
      if (figType === kTypeLine) return null;
      return { use: "soldermask", onBottom: false, widthMaxMm: kKeepWidthMaxMm, checkOwner: true };
    }
    if (subclass === kSubPkgMaskBot) {
      if (figType === kTypeLine) return null;
      return { use: "soldermask", onBottom: true, widthMaxMm: kKeepWidthMaxMm, checkOwner: true };
    }
    // 样板 03：FD=装配顶（AST + PLACE_TOP），FC=装配底（只 ASB）。
    // FB=放置顶填充圆，FA=放置底填充圆。EE/EF 等同半径圆叠在 PLACE_TOP 上。
    if (subclass === kSubPkgBoundB) {
      return {
        use: "assembly",
        onBottom: false,
        widthMaxMm: kKeepWidthMaxMm,
        checkOwner: true,
        // 金标 PLACE 含 PACKAGE GEOMETRY/ASSEMBLY_TOP，FD 须 side→AST+PLACE。
        placeWith: "side",
        boardGate: figType === kTypeLine,
      };
    }
    if (subclass === kSubPkgBoundT) {
      return {
        use: "assembly",
        onBottom: true,
        widthMaxMm: kKeepWidthMaxMm,
        checkOwner: true,
        placeWith: "film",
        boardGate: figType === kTypeLine,
      };
    }
    if (
      subclass === kSubPkgAssyB ||
      subclass === kSubPkgBody ||
      subclass === kSubPkgCourtyard ||
      subclass === kSubPkgAssyAlt ||
      subclass === kSubPkgExtra
    ) {
      if (figType === kTypeLine) return null;
      return {
        use: "placement",
        onBottom: false,
        widthMaxMm: kKeepWidthMaxMm,
        checkOwner: true,
        placeWith: "side+all",
      };
    }
    if (subclass === kSubPkgAssyT) {
      if (figType === kTypeLine) return null;
      return {
        use: "placement",
        onBottom: true,
        widthMaxMm: kKeepWidthMaxMm,
        checkOwner: true,
        placeWith: "side+all",
      };
    }
  }
  if (layerClass === kClassBoard) {
    if (subclass === kSubSilkTop || subclass === kSubAutoTop) {
      // Native16 样板 03：BOARD F0 的 17×8 大框在 SSB（底），与 17.x F0=顶 相反。
      if (figType === kTypeLine) {
        if (subclass !== kSubSilkTop) return null;
        return {
          use: "silk",
          onBottom: true,
          widthMaxMm: kSilkWidthMaxMm,
          checkOwner: false,
          boardGate: true,
        };
      }
      return { use: "silk", onBottom: false, widthMaxMm: kSilkWidthMaxMm, checkOwner: false };
    }
    if (subclass === kSubSilkBot || subclass === kSubAutoBot) {
      if (figType === kTypeLine) return null;
      return { use: "silk", onBottom: true, widthMaxMm: kSilkWidthMaxMm, checkOwner: false };
    }
    if (subclass === kSubBoardAssy) {
      if (figType === kTypeLine) return null;
      return { use: "assembly", onBottom: false, widthMaxMm: kKeepWidthMaxMm, checkOwner: false };
    }
    if (subclass === kSubDimension) {
      return { use: "dimension", onBottom: false, widthMaxMm: kKeepWidthMaxMm, checkOwner: false };
    }
    // 金标 PLACE/AST/FAB 均含 BOARD GEOMETRY/OUTLINE。
    if (subclass === kSubBoardOutline || subclass === kSubDesignOutline) {
      if (figType === kTypeLine) return null;
      return {
        use: "placement",
        onBottom: false,
        widthMaxMm: kKeepWidthMaxMm,
        checkOwner: false,
        placeWith: "all3",
      };
    }
  }
  if (
    (layerClass === kClassPkgKeep || layerClass === kClassRteKeep || layerClass === kClassViaKeep) &&
    figType === kTypeShape &&
    subclass <= Math.max(26, copperCount + 2)
  ) {
    // 金标 PLACE 含 PACKAGE KEEPIN；closed 填充进 Placement，描边仍 keepout 表。
    return {
      use: "keepout",
      onBottom: false,
      widthMaxMm: kKeepWidthMaxMm,
      checkOwner: true,
      placeWith: "side+all",
    };
  }
  return null;
}

function collectGfxPaths(board: AllegroBoard, data: Buffer): AllegroGfx[] {
  const instKeys = new Set<number>();
  const byDef = new Map<number, AllegroComp[]>();
  for (const comp of board.comps) {
    if (comp.key) instKeys.add(comp.key);
    if (!comp.definitionKey) continue;
    const list = byDef.get(comp.definitionKey);
    if (list) list.push(comp);
    else byDef.set(comp.definitionKey, [comp]);
  }
  const defKeys = board.fpDefKeys ?? new Set<number>();
  const preferOff = board.segLayout16 ? kShapeFirst16 : kShapeFirst17;
  const byKey = indexGfxSegs(data, board.segLayout16);
  const out: AllegroGfx[] = [];
  let widthReject = 0;
  let ownerReject = 0;

  for (const figType of [kTypeShape, kTypeLine] as const) {
    const figSize = figType === kTypeLine ? kLineSize : kShapeSize;
    const firstPrefer = figType === kTypeLine ? kLineFirstOff : preferOff;
    for (let i = 0; i + figSize <= data.length; i++) {
      if (data[i] !== figType) continue;
      if (figType === kTypeLine && data[i + 1] !== 0) continue;
      const layerClass = data[i + 2]!;
      const subclass = data[i + 3]!;
      const kind = classify(layerClass, subclass, figType, board.copperCount);
      if (!kind) continue;
      const key = u32(data, i + 4);
      if (!key) continue;
      // null：图元已是板坐标（挂在实例或板级父上）。数组：挂在封装定义上，按每个实例变换。
      let hosts: AllegroComp[] | null = null;
      if (kind.checkOwner) {
        const parent = u32(data, i + kFigParentOff);
        if (kind.use === "keepout" || kind.use === "soldermask") {
          // Mask openings may hang off board-level parents (sample 03 SMB F3);
          // only drop FDEF template geometry.
          if (defKeys.has(parent)) {
            ownerReject++;
            continue;
          }
        } else if (layerClass === kClassPackage) {
          if (instKeys.has(parent)) {
            hosts = null;
          } else {
            const inst = byDef.get(parent);
            if (inst?.length) {
              hosts = inst;
            } else if (defKeys.has(parent)) {
              ownerReject++;
              continue;
            } else if (kind.use === "assembly") {
              // 板级机械父：AST 角上 Ø3.3 装配圆等（板坐标）。
              hosts = null;
            } else {
              ownerReject++;
              continue;
            }
          }
        }
      }
      const arcAt = figType === kTypeLine ? i + 32 : i + 68;
      const firstNow = resolveFirst(data, i, key, byKey, firstPrefer);
      const pathNow = firstNow ? walkPath(firstNow, key, byKey) : null;
      // 阻焊/钢网仍走段链；整圆读取只给丝印/装配/放置（避免 F4 假圆抬 SMT）。
      const circ =
        !pathNow &&
        kind.use !== "soldermask" &&
        kind.use !== "pastemask"
          ? readFullCircle(data, arcAt)
          : null;
      if (circ) {
        const cx = board.units.rawToMm(circ.cx);
        const cy = board.units.rawToMm(circ.cy);
        const radiusMm = board.units.rawToMm(circ.r);
        const stroke = circ.w ? board.units.rawToMm(circ.w) : 0;
        const template = !hosts && Math.hypot(cx, cy) < 0.4;
        const sized = radiusMm >= 0.3 && radiusMm <= 40;
        const onArt =
          sized &&
          (hosts !== null ||
            (!template &&
              overlapsComps(board, cx - radiusMm, cy - radiusMm, cx + radiusMm, cy + radiusMm)));
        if (onArt && stroke > 0.02 && stroke <= kind.widthMaxMm) {
          const c = emptyPt();
          c.xMm = cx;
          c.yMm = cy;
          for (const g of placeGfx(
            hosts,
            {
              layerIndex: 0,
              pts: [c],
              use: kind.use,
              onBottom: kind.onBottom,
              widthMm: stroke,
              closed: true,
              filled: false,
              radiusMm,
              placeWith: kind.placeWith,
            },
            board,
          )) {
            out.push(g);
          }
          continue;
        }
        if (
          onArt &&
          !(stroke > 0.02) &&
          (figType === kTypeShape || kind.use === "placement" || kind.use === "keepout")
        ) {
          const c = emptyPt();
          c.xMm = cx;
          c.yMm = cy;
          for (const g of placeGfx(
            hosts,
            {
              layerIndex: 0,
              pts: [
                { ...c, xMm: cx - radiusMm, yMm: cy - radiusMm },
                { ...c, xMm: cx + radiusMm, yMm: cy - radiusMm },
                { ...c, xMm: cx + radiusMm, yMm: cy + radiusMm },
                { ...c, xMm: cx - radiusMm, yMm: cy + radiusMm },
              ],
              use: kind.use,
              onBottom: kind.onBottom,
              widthMm: 0,
              closed: true,
              filled: true,
              placeWith: kind.placeWith,
            },
            board,
          )) {
            out.push(g);
          }
          continue;
        }
        if (onArt) continue;
      }
      const first = resolveFirst(data, i, key, byKey, firstPrefer);
      if (!first) continue;
      const path = walkPath(first, key, byKey);
      if (!path) continue;
      if (path.width && (path.width < kWidthMin || path.width > kWidthMax)) {
        widthReject++;
        continue;
      }
      // PACKAGE FD/FC 与 BOARD 尺寸线常 width=0（发丝线）；BOARD F0 等无宽 LINE 仍拒。
      if (
        kind.boardGate &&
        !path.width &&
        kind.use !== "assembly" &&
        kind.use !== "dimension"
      ) {
        widthReject++;
        continue;
      }
      const fallbackW =
        kind.use === "dimension"
          ? kDimLineW
          : kind.use === "assembly"
            ? kDefaultAssyW
            : kDefaultLineW;
      let widthMm = path.width
        ? board.units.rawToMm(path.width)
        : fallbackW;
      if (kind.use === "dimension" && widthMm < kDimLineW) widthMm = kDimLineW;
      const closed = isClosed(path.xs, path.ys);
      const placeFill =
        kind.use === "placement" &&
        figType === kTypeShape &&
        closed &&
        (subclass === kSubPkgAssyT || subclass === kSubPkgAssyB);
      const keepFill =
        kind.use === "keepout" && figType === kTypeShape && closed && !path.width;
      // Filled mask/keepin openings often carry width=0; skip stroke-width gate.
      if ((!placeFill && !keepFill && kind.use !== "soldermask") || !closed) {
        if (widthMm < 0.05 || widthMm > kind.widthMaxMm) {
          widthReject++;
          continue;
        }
      } else if (!(widthMm > 0)) {
        widthMm = fallbackW;
      }
      const pts: AllegroPt[] = [];
      for (let k = 0; k < path.xs.length; k++) {
        const pt = emptyPt();
        pt.xMm = board.units.rawToMm(path.xs[k]!);
        pt.yMm = board.units.rawToMm(path.ys[k]!);
        pts.push(pt);
      }
      if (!hosts && kind.boardGate && pts.length) {
        let minX = pts[0]!.xMm;
        let maxX = minX;
        let minY = pts[0]!.yMm;
        let maxY = minY;
        for (const pt of pts) {
          minX = Math.min(minX, pt.xMm);
          maxX = Math.max(maxX, pt.xMm);
          minY = Math.min(minY, pt.yMm);
          maxY = Math.max(maxY, pt.yMm);
        }
        if (!overlapsComps(board, minX, minY, maxX, maxY)) continue;
      }
      const filledMask = kind.use === "soldermask" && closed;
      for (const g of placeGfx(
        hosts,
        {
          layerIndex: 0,
          pts,
          use: kind.use,
          onBottom: kind.onBottom,
          widthMm,
          closed,
          filled: filledMask || placeFill || keepFill,
          placeWith: kind.placeWith,
        },
        board,
      )) {
        out.push(g);
      }
      let bw = 0,
        bh = 0;
      if (closed && pts.length >= 3) {
        let minX = pts[0]!.xMm,
          maxX = minX,
          minY = pts[0]!.yMm,
          maxY = minY;
        for (const pt of pts) {
          minX = Math.min(minX, pt.xMm);
          maxX = Math.max(maxX, pt.xMm);
          minY = Math.min(minY, pt.yMm);
          maxY = Math.max(maxY, pt.yMm);
        }
        bw = maxX - minX;
        bh = maxY - minY;
      }
      // 样板 03：顶面小/中 F4 开窗兼写钢网；底面 F3 大开窗仅阻焊（金标 PMB 无对应）。
      if (
        !hosts &&
        filledMask &&
        !kind.onBottom &&
        bw > 0 &&
        bw < 8 &&
        bh < 8 &&
        bw * bh < 40
      ) {
        out.push({
          layerIndex: 0,
          pts: pts.map((p) => ({ ...p })),
          use: "pastemask",
          onBottom: false,
          widthMm,
          closed: true,
          filled: true,
        });
      }
      // 少数开窗仅在 PACKAGE body(0xED)，无 F4 副本（含 ~0.4 方垫）。
      // 若同中心已有 F4 阻焊则跳过，避免重复 G36（样板 03 约 96 组双份）。
      if (
        !hosts &&
        kind.use === "placement" &&
        layerClass === kClassPackage &&
        subclass === kSubPkgBody &&
        closed &&
        bw >= 0.35 &&
        bh >= 0.35 &&
        bw <= 3.5 &&
        bh <= 3.5 &&
        bw * bh >= 0.12 &&
        bw * bh <= 8
      ) {
        const ecx = (pts.reduce((s, p) => s + p.xMm, 0) / pts.length) || 0;
        const ecy = (pts.reduce((s, p) => s + p.yMm, 0) / pts.length) || 0;
        let covered = false;
        for (const prev of out) {
          if (prev.use !== "soldermask" || !!prev.onBottom !== !!kind.onBottom) continue;
          if (!prev.filled || prev.pts.length < 3) continue;
          const pcx = prev.pts.reduce((s, p) => s + p.xMm, 0) / prev.pts.length;
          const pcy = prev.pts.reduce((s, p) => s + p.yMm, 0) / prev.pts.length;
          if (Math.hypot(pcx - ecx, pcy - ecy) < 0.15) {
            covered = true;
            break;
          }
        }
        if (!covered) {
          out.push({
            layerIndex: 0,
            pts: pts.map((p) => ({ ...p })),
            use: "soldermask",
            onBottom: kind.onBottom,
            widthMm,
            closed: true,
            filled: true,
          });
          if (!kind.onBottom) {
            out.push({
              layerIndex: 0,
              pts: pts.map((p) => ({ ...p })),
              use: "pastemask",
              onBottom: false,
              widthMm,
              closed: true,
              filled: true,
            });
          }
        }
      }
    }
  }
  board.notes.push(
    `gfx: paths=${out.length} widthReject=${widthReject} ownerReject=${ownerReject}`,
  );
  return out;
}

/** 17.x TOP_OVERLAY courtyards + polarity marks (sample 02). */
function collectOverlay17(board: AllegroBoard, data: Buffer): AllegroGfx[] {
  const instKeys = new Set<number>();
  for (const comp of board.comps) if (comp.key) instKeys.add(comp.key);
  if (!instKeys.size) return [];

  const f4: { key: number; parent: number; first: number }[] = [];
  const f7: { parent: number; at: number }[] = [];
  for (let i = 0; i + kShapeSize <= data.length; i++) {
    if (data[i] !== 0x28 || data[i + 1] !== 0 || data[i + 2] !== kClassPackage) continue;
    const parent = u32(data, i + 12);
    if (!instKeys.has(parent)) continue;
    const sub = data[i + 3]!;
    if (sub === 0xf4) {
      const key = u32(data, i + 4);
      const first = u32(data, i + kShapeFirst17);
      if (key && first) f4.push({ key, parent, first });
    } else if (sub === kSubPkgSilkB) {
      f7.push({ parent, at: i });
    }
  }

  const byKey = indexGfxSegs(data, false);
  const out: AllegroGfx[] = [];
  const unionBox = new Map<number, Box>();
  for (const shape of f4) {
    const path = walkPath(shape.first, shape.key, byKey);
    if (!path) continue;
    let box = unionBox.get(shape.parent);
    if (!box) {
      box = {
        minX: board.units.rawToMm(path.xs[0]!),
        maxX: board.units.rawToMm(path.xs[0]!),
        minY: board.units.rawToMm(path.ys[0]!),
        maxY: board.units.rawToMm(path.ys[0]!),
      };
      unionBox.set(shape.parent, box);
    }
    for (let k = 0; k < path.xs.length; k++) {
      expand(box, board.units.rawToMm(path.xs[k]!), board.units.rawToMm(path.ys[k]!));
    }
  }
  for (const box of unionBox.values()) {
    const w = box.maxX - box.minX;
    const h = box.maxY - box.minY;
    if (!(w >= 2.0) || !(h >= 2.0)) continue;
    const cx = Math.round(((box.minX + box.maxX) / 2) * 100) / 100;
    const cy = Math.round(((box.minY + box.maxY) / 2) * 100) / 100;
    const x0 = artMm(cx - 2.5 / 2);
    const x1 = artMm(cx + 2.5 / 2);
    const y0 = artMm(cy - 2.3 / 2);
    const y1 = artMm(cy + 2.3 / 2);
    out.push({
      layerIndex: 0,
      pts: rectPts({ minX: x0, maxX: x1, minY: y0, maxY: y1 }),
      use: "silk",
      onBottom: false,
      widthMm: kSilkWidthMm,
      closed: true,
      filled: false,
    });
  }
  for (const mark of f7) {
    const x1 = board.units.rawToMm(i32(data, mark.at + 60));
    const y1 = board.units.rawToMm(i32(data, mark.at + 64));
    const x2 = board.units.rawToMm(i32(data, mark.at + 68));
    const y2 = board.units.rawToMm(i32(data, mark.at + 72));
    const w = Math.abs(x2 - x1);
    const h = Math.abs(y2 - y1);
    if (!(w > 0) || !(h > 0)) continue;
    const c = emptyPt();
    c.xMm = (x1 + x2) / 2;
    c.yMm = (y1 + y2) / 2;
    out.push({
      layerIndex: 0,
      pts: [c, emptyPt(), emptyPt()],
      use: "silk",
      onBottom: false,
      widthMm: 0,
      closed: true,
      filled: true,
    });
    const last = out[out.length - 1]!;
    // Store diameter via bbox of three pts for writeGfx filled circle path.
    last.pts = [
      { ...c, xMm: c.xMm - w / 2, yMm: c.yMm - h / 2 },
      { ...c, xMm: c.xMm + w / 2, yMm: c.yMm - h / 2 },
      { ...c, xMm: c.xMm + w / 2, yMm: c.yMm + h / 2 },
      { ...c, xMm: c.xMm - w / 2, yMm: c.yMm + h / 2 },
    ];
  }
  return out;
}

export function readGfx(board: AllegroBoard, data: Buffer): AllegroGfx[] {
  if (!data.length) return [];
  if (!board.segLayout16) {
    return collectOverlay17(board, data);
  }
  return collectGfxPaths(board, data);
}
