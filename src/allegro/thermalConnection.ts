import { mmToStore } from "./layers.js";
import type { PinFilm } from "./artworkSuppress.js";
import type { AllegroBoard, AllegroPt, AllegroPadLayer } from "./types.js";

/** DBU 整数射线判定。弧与弦围成的弓形包含查询点时需额外翻转一次奇偶性。 */
export function ringContainsPin(ring: AllegroPt[], x: number, y: number): boolean | undefined {
  // 两个不同端点可以用两条弧，或一条弧及其弦，围成非退化区域。
  if (ring.length < 2 || (ring.length === 2 && !ring.some(p => p.isArc))) return;
  let inside = false;
  // 显式重复首点时，闭合边已经存于尾点，不能再把首点作为一条零长弧。
  const repeated = ring[0]!.xMm === ring.at(-1)!.xMm && ring[0]!.yMm === ring.at(-1)!.yMm;
  if (repeated && ring.length < 3) return;
  for (let i = repeated ? 1 : 0; i < ring.length; i++) {
    const p = ring[(i + ring.length - 1) % ring.length]!, q = ring[i]!;
    const ax = mmToStore(p.xMm) - x, ay = mmToStore(p.yMm) - y;
    const bx = mmToStore(q.xMm) - x, by = mmToStore(q.yMm) - y;
    // 与原生通路的有符号 64 位行列式使用相同的可验证范围。
    if (Math.max(Math.abs(ax),Math.abs(ay),Math.abs(bx),Math.abs(by)) > 0x7fffffff) return;
    // 源端点一定在边界上，即使半径与端点在源板上分别取整。
    if (!bx && !by) return;
    if (!q.isArc && ((ay > 0 && by > 0) || (ay < 0 && by < 0))) continue;
    const det = BigInt(ax)*BigInt(by) - BigInt(bx)*BigInt(ay);
    const onChord = !det && Math.min(ax,bx) <= 0 && Math.max(ax,bx) >= 0 &&
      Math.min(ay,by) <= 0 && Math.max(ay,by) >= 0;
    if (q.isArc) {
      const dx = mmToStore(q.cxMm) - x, dy = mmToStore(q.cyMm) - y;
      const r = mmToStore(q.radiusMm);
      if (r <= 0 || Math.max(Math.abs(dx),Math.abs(dy),r) > 0x7fffffff) return;
      if (ax === bx && ay === by) return;
      const dist = BigInt(dx)**2n + BigInt(dy)**2n - BigInt(r)**2n;
      // 弦是辅助线。点恰在弦上时按向右、再向上的符号次序选侧，
      // 即 det + (ay-by)ε + (bx-ax)ε² 的符号；不移动坐标或设置容差。
      if (onChord && dist >= 0n) return;
      const left = det ? det > 0n : ay !== by ? ay > by : bx > ax;
      if (left === q.clockwise) {
        // 支撑圆的另一段不属于本弧，不能把它判成铜区边界。
        if (!dist) return;
        if (dist < 0n) inside = !inside;
      }
    } else if (onChord) return;
    // 半开水平射线只计严格在右侧的交点；过查询点的辅助弦不计。
    if (det && (ay > 0) !== (by > 0) && (det > 0n) === (by > ay)) inside = !inside;
  }
  return inside;
}

// 检查使用实际铜岛的正片，不以热槽直径或开窗大小猜测连接方式。
// 只有普通盘完全落在钻孔内且孔壁与本层同网铜之间有明确净空时才抑制。
function isolatedBarrel(board: AllegroBoard, net: string, lid: number, x: number, y: number, drill: number) {
  if (!net || board.segs.some(s => s.layerIndex === lid && s.netName === net)) return false;
  let cleared = false;
  for (const island of board.pours) {
    if (island.layerIndex !== lid || island.netName !== net) continue;
    // 同心完整圆孔必须严格包住孔壁。判定只对该孔所属的岛生效。
    const clear = island.holes.some(h => {
      if (h.length < 3 || ringContainsPin(h, x, y) !== true) return false;
      const repeated = h[0]!.xMm === h.at(-1)!.xMm && h[0]!.yMm === h.at(-1)!.yMm;
      const arcs = repeated ? h.slice(1) : h;
      return arcs.every(q => q.isArc && q.clockwise === arcs[0]!.clockwise &&
        mmToStore(q.cxMm) === x && mmToStore(q.cyMm) === y &&
        mmToStore(q.radiusMm) === mmToStore(arcs[0]!.radiusMm) && 2 * mmToStore(q.radiusMm) > drill);
    });
    if (clear) { cleared = true; continue; }
    // 其它岛只有在整个外环（含圆弧支撑圆）与钻孔严格分离时才可排除。
    if (island.pts.length < 3) return false;
    let left = Infinity, bottom = Infinity, right = -Infinity, top = -Infinity;
    for (const q of island.pts) {
      const px = mmToStore(q.xMm), py = mmToStore(q.yMm);
      const cx = q.isArc ? mmToStore(q.cxMm) : px, cy = q.isArc ? mmToStore(q.cyMm) : py;
      const r = q.isArc ? mmToStore(q.radiusMm) : 0;
      if (q.isArc && !(r > 0)) return false;
      left = Math.min(left, px, cx - r);
      bottom = Math.min(bottom, py, cy - r);
      right = Math.max(right, px, cx + r);
      top = Math.max(top, py, cy + r);
    }
    if (2 * Math.max(left - x, x - right, bottom - y, y - top) <= drill) return false;
  }
  return cleared;
}

/** 每个放置引脚单独求值，缓存的源栈不能被一个实例的连通结果污染。 */
export function resolveThermalPins(board: AllegroBoard, films?: PinFilm[], trackRelief = false) {
  const negative = board.plotNegByLayer.some(Boolean);
  if (!negative && !board.viaSuppressByLayer?.some(Boolean) && !films?.some(f => f.darkFlashes.size)
      && !board.pads.some(p => p.layerGeometries.some(l => l.regularFlashName))) return;
  // 17.2 负片上，同网走线端点落在孔心时该实例使用普通盘清除。
  const trackEnds = new Set<string>();
  const endKey = (lid: number, net: string, x: number, y: number) => `${lid}|${x}|${y}|${net}`;
  if (trackRelief) for (const s of board.segs) {
    if (!board.plotNegByLayer[s.layerIndex] || !s.netName) continue;
    trackEnds.add(endKey(s.layerIndex, s.netName, mmToStore(s.x1Mm), mmToStore(s.y1Mm)));
    trackEnds.add(endKey(s.layerIndex, s.netName, mmToStore(s.x2Mm), mmToStore(s.y2Mm)));
  }
  const onTrack = (lid: number, net: string, x: number, y: number) =>
    trackEnds.size > 0 && !!net && trackEnds.has(endKey(lid, net, x, y));
  function resolve(l: AllegroPadLayer, lid: number, net: string, x: number, y: number, stack?: string, emptyPinSlot = false) {
    // 任一独立同网实铜岛包含引脚即可。孔仅对所属岛生效，边界不猜。
    let uncertain = false;
    for (const p of board.pours) {
      if (p.layerIndex !== lid || !net || p.netName !== net) continue;
      const outer = ringContainsPin(p.pts, x, y);
      if (outer === false) continue;
      let inHole = false, ambiguous = outer === undefined;
      for (const h of p.holes) {
        const hit = ringContainsPin(h, x, y);
        if (hit) { inHole = true; break; }
        if (hit === undefined) ambiguous = true;
      }
      if (inHole) continue;
      if (ambiguous) {
        uncertain = true;
        continue;
      }
      if (l.thermal) return { ...l, thermalConnected: true };
      // 负片同网实铜用热槽。通孔引脚显式空槽时以本层普通盘清除，避让盘留给未连接实例。
      if ((emptyPinSlot || (stack && films?.[lid]?.regularReliefs.has(stack))) && [2, 5, 6, 11].includes(l.figType))
        return { ...l, regularRelief: true };
      return l;
    }
    if (!uncertain && onTrack(lid, net, x, y))
      return [2, 5, 6, 11].includes(l.figType) ? { ...l, regularRelief: true } : l;
    // 无同网岛时只发布 AntiPad；不拿热槽半径代替异网开口。
    return !uncertain && l.antipad ? { ...l, antipadActive: true } : l;
  }
  // 过孔扫描已将翻面实例映射到板层和板坐标。只对有完整符号的负片层选槽。
  for (const via of board.vias ?? []) {
    const x = mmToStore(via.xMm), y = mmToStore(via.yMm);
    via.layerGeometries = via.layerGeometries.map(l => {
      const lid = l.layerIndex;
      if (!board.plotNegByLayer[lid]) return l;
      if (l.thermal) return resolve(l, lid, via.netName, x, y);
      // 避让槽由焊盘栈显式给出，是否启用走线端点解析不改变槽的存在。
      if (l.antipad || onTrack(lid, via.netName, x, y)) return resolve(l, lid, via.netName, x, y, via.stackName);
      if (via.stackName && films?.[lid]?.regularReliefs.has(via.stackName)) {
        // 本层没有热槽和避让槽时，胶片声明的普通盘就是清除图形。
        if (!l.antipad && [2, 5, 6, 11].includes(l.figType)) return { ...l, regularRelief: true };
        return resolve(l, lid, via.netName, x, y, via.stackName);
      }
      return l;
    });
  }
  const owners = new Map(board.comps.map(c => [c.key, c]));
  for (const pin of board.pads) {
    if (pin.drillMm <= 0) continue;
    const declaredRelief = !!pin.stackName && !!films?.some(f => f.regularReliefs.has(pin.stackName));
    if (!declaredRelief && !pin.layerGeometries.some(l => l.thermal || l.antipad)) continue;
    const place = pin.boardLevel ? undefined : owners.get(pin.sourceInstKey);
    if (!pin.boardLevel && !place) continue;
    const angle = (place?.angleDeg ?? 0) * Math.PI / 180;
    const local = place?.onBottom ? -pin.xMm : pin.xMm;
    const x = mmToStore((place?.xMm ?? 0) + local * Math.cos(angle) - pin.yMm * Math.sin(angle));
    const y = mmToStore((place?.yMm ?? 0) + local * Math.sin(angle) + pin.yMm * Math.cos(angle));
    pin.layerGeometries = pin.layerGeometries.map(l => {
      const lid = (place?.onBottom || (pin.boardLevel && pin.onBottom)) ? board.copperCount - 1 - l.layerIndex : l.layerIndex;
      // 负片本层既无热槽也无避让槽时，出片日志的普通盘替代不依赖其它层的槽。
      if (!l.thermal && !l.antipad) {
        if (board.plotNegByLayer[lid] && pin.stackName && films?.[lid]?.regularReliefs.has(pin.stackName) &&
            [2, 5, 6, 11].includes(l.figType))
          return { ...l, regularRelief: true };
        return l;
      }
      if (!board.plotNegByLayer[lid]) {
        const rotation = (Math.round(((place?.angleDeg ?? 0) + pin.angleDeg)*1000) % 360000 + 360000) % 360000;
        // Native16 与 17.2 的普通槽、热槽和 FDEF 共用名称键时，正片沿用定义单环和普通槽偏移。
        const nativeFlash = l.sourceFigType === 2 && !!l.thermal?.key;
        if (l.regularFlashName && !place?.onBottom && !pin.onBottom && l.figType === 2 &&
            (nativeFlash || films?.[lid]?.darkFlashes.get(l.regularFlashName)?.has(rotation)) &&
            l.thermal?.rings.length === 1) {
          return { ...l, figType:22, sourceFigType:23, sizeXMm:l.thermalSizeXMm!, sizeYMm:l.thermalSizeYMm!,
            outline:l.thermal.rings[0]! };
        }
        // YES 只处理明确的内层同心圆盘。DYNAMIC、保留未用盘和外层沿用源栈。
        const drill = mmToStore(pin.drillMm);
        if (board.segLayout16 && lid > 0 && lid < board.copperCount - 1 &&
            board.viaSuppressByLayer?.[lid] && !board.suppressDynamicByLayer?.[lid] && !pin.keepUnusedInternal &&
            l.figType === 2 && l.sizeXMm > 0 && l.sizeXMm === l.sizeYMm && !l.offsetXMm && !l.offsetYMm &&
            mmToStore(l.sizeXMm) <= drill && isolatedBarrel(board, pin.netName, lid, x, y, drill)) {
          return { ...l, suppressRegular: true };
        }
        return l;
      }
      const emptyPinSlot = !!l.emptyThermalSlot && !!l.antipad && l.sizeXMm > 0 && l.sizeYMm > 0;
      return resolve(l, lid, pin.netName, x, y, pin.stackName, emptyPinSlot);
    });
  }
}

/** 将指定 PIN 负片的实铜归属固化到实例，不能按栈名共享选择结果。 */
export function resolveTopSolderPad(board: AllegroBoard, regularStacks?: ReadonlySet<string>) {
  const owners = new Map(board.comps.map(c => [c.key, c]));
  for (const pin of board.pads) {
    // 原生独立负片按实例的顶层槽确认普通盘，不能借用同名栈的热槽。
    if (regularStacks) {
      if (!regularStacks.has(pin.stackName)) continue;
    } else {
      const top = pin.layerGeometries.filter(l => l.layerIndex === 0);
      if (top.length !== 1 || top[0]!.thermal || top[0]!.antipad) continue;
    }
    if (!pin.hasCopper || !pin.netName || pin.drillMm > 0 || pin.onBottom) continue;
    const place = pin.boardLevel ? undefined : owners.get(pin.sourceInstKey);
    if ((!pin.boardLevel && !place) || place?.onBottom) continue;
    const angle = (place?.angleDeg ?? 0) * Math.PI / 180;
    const x = mmToStore((place?.xMm ?? 0) + pin.xMm * Math.cos(angle) - pin.yMm * Math.sin(angle));
    const y = mmToStore((place?.yMm ?? 0) + pin.xMm * Math.sin(angle) + pin.yMm * Math.cos(angle));
    // 只扣除本岛的孔，落在轮廓或孔边界上时不据此判定连通。
    pin.solderPadTop = board.pours.some(p => p.layerIndex === 0 && p.netName === pin.netName &&
      ringContainsPin(p.pts, x, y) === true && p.holes.every(h => ringContainsPin(h, x, y) === false));
  }
}
