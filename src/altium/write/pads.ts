import type { AltiumBoard, AltiumComp, AltiumPad, AltiumRule } from "../types.js";
import { LayerType, mmToStore } from "../layers.js";
import { TableId, WriteCtx, resolveNetName } from "./context.js";

function ruleExpandMm(rules: AltiumRule[], kind: string, preferName: string): number {
  let byName: AltiumRule | undefined;
  let byAll: AltiumRule | undefined;
  let allPri = -1;
  const want = kind.toUpperCase();
  for (const rule of rules) {
    if (rule.kind.toUpperCase() !== want || !rule.enabled) continue;
    if (rule.name.toLowerCase() === preferName.toLowerCase()) byName = rule;
    if (rule.scopeAll && rule.priority >= allPri) {
      allPri = rule.priority;
      byAll = rule;
    }
  }
  const pick = byName ?? byAll;
  return pick ? pick.gapMm : 0;
}

/** Pad-level expansion; <0 means follow board SolderMaskExpansion / PasteMaskExpansion. */
function padExpandMm(padValue: number, rules: AltiumRule[], kind: string, preferName: string): number {
  if (padValue >= 0) return padValue;
  return ruleExpandMm(rules, kind, preferName);
}

function stackKey(pad: AltiumPad): string {
  const shapeTag = pad.isCircle
    ? "circ"
    : pad.cornerRMm > 1e-9
      ? "rrect"
      : "rect";
  const side = pad.altiumLayer === 32 ? "b" : "t";
  return `ad_${shapeTag}_${pad.sizeXMm.toFixed(4)}x${pad.sizeYMm.toFixed(4)}_r${pad.cornerRMm.toFixed(4)}_d${pad.drillMm.toFixed(4)}_s${pad.slotLenMm.toFixed(4)}_m${pad.solderExpMm.toFixed(4)}_p${pad.pasteExpMm.toFixed(4)}_${side}${pad.thruHole ? 1 : 0}`;
}

function padGeomTypes(pad: AltiumPad): {
  gtype: number;
  shapeClass: string;
  cornerR: number;
} {
  if (pad.isCircle) {
    return { gtype: 2, shapeClass: "circle", cornerR: 0 };
  }
  // 非正圆：有显式圆角 → roundrect(3)；仅宽高不等 → oval/obround(4)。
  // 勿再写成 roundrect+type3 冒充椭圆（会与 KiCad 真圆角焊盘冲突）。
  if (pad.cornerRMm > 1e-9) {
    return {
      gtype: 3,
      shapeClass: "roundrect",
      cornerR: pad.cornerRMm,
    };
  }
  if (Math.abs(pad.sizeXMm - pad.sizeYMm) > 1e-4) {
    return {
      gtype: 4,
      shapeClass: "oval",
      cornerR: 0,
    };
  }
  return { gtype: 1, shapeClass: "rect", cornerR: 0 };
}

function appendPadGeom(
  ctx: WriteCtx,
  stackNode: string,
  pad: AltiumPad,
  layerId: number,
  scope: string,
  expandMm: number,
): void {
  const { gtype, shapeClass, cornerR } = padGeomTypes(pad);
  const w = mmToStore(Math.max(0, pad.sizeXMm + 2 * expandMm));
  const h = mmToStore(Math.max(0, pad.sizeYMm + 2 * expandMm));
  const gid = ctx.edit.nextId("pad_geometry", TableId.PadGeometry);
  ctx.edit.table("pad_geometry").add({
    id: gid,
    layer_scope: scope,
    layer_id: String(layerId),
    // pinGeometry 只消费 pad_use_type=1；阻焊/锡膏外扩后仍须为 1，否则 Gerber 无开窗。
    pad_use_type: "1",
    geometry_type: String(gtype),
    shape_class: shapeClass,
    width_mm: String(w),
    height_mm: String(h),
    diameter_mm: gtype === 2 ? String(w) : "0",
    corner_radius_mm:
      gtype === 3 ? String(mmToStore(Math.max(0, cornerR + expandMm))) : "0",
    rotation_deg: "0",
  });
  ctx.edit.addNode(gid, stackNode);
}

function ensureStack(
  ctx: WriteCtx,
  cache: Map<string, string>,
  pad: AltiumPad,
): string {
  const key = stackKey(pad);
  const hit = cache.get(key);
  if (hit) return hit;
  const copper = ctx.copper;
  const topCu = LayerType.Conductor1;
  const botCu = topCu + copper - 1;
  const onBottom = pad.altiumLayer === 32;
  const stackId = ctx.edit.nextId("padstack_def", TableId.PadstackDef);
  ctx.edit.table("padstack_def").add({
    id: stackId,
    padstack_name: key,
    definition_key: key,
    unit_name: "mm",
    object_type: pad.thruHole ? "2" : "1",
    drill_type: pad.thruHole && pad.drillMm > 0 ? "1" : "0",
    layer_from_id: String(pad.thruHole ? topCu : onBottom ? botCu : topCu),
    layer_to_id: String(pad.thruHole ? botCu : onBottom ? botCu : topCu),
    number: pad.name,
  });
  const stackNode = ctx.edit.addNode(stackId);

  if (pad.thruHole) {
    appendPadGeom(ctx, stackNode, pad, topCu, "Begin", 0);
    for (let i = 1; i < copper - 1; i++) {
      appendPadGeom(ctx, stackNode, pad, topCu + i, `Inner_${i}`, 0);
    }
    if (botCu !== topCu) appendPadGeom(ctx, stackNode, pad, botCu, "End", 0);
  } else if (onBottom) {
    appendPadGeom(ctx, stackNode, pad, botCu, "End", 0);
  } else {
    appendPadGeom(ctx, stackNode, pad, topCu, "Begin", 0);
  }

  const maskScopeTop = "Solder_Top";
  const maskScopeBot = "Solder_Bottom";
  const maskExp = padExpandMm(
    pad.solderExpMm,
    ctx.src.rules,
    "SOLDERMASKEXPANSION",
    "SolderMaskExpansion",
  );
  const pasteExp = padExpandMm(
    pad.pasteExpMm,
    ctx.src.rules,
    "PASTEMASKEXPANSION",
    "PasteMaskExpansion",
  );
  // Altium paste Gerber is SMD-only (AD001 Top Paste flashes ≈ SMD count).
  // Thru-hole pads get mask but not paste — matches KiCad wantsPaste(layers).
  if (onBottom) {
    appendPadGeom(ctx, stackNode, pad, LayerType.SoldermaskBottom, maskScopeBot, maskExp);
    if (!pad.thruHole) {
      appendPadGeom(ctx, stackNode, pad, LayerType.PastemaskBottom, "Paste_Bottom", pasteExp);
    }
  } else {
    appendPadGeom(ctx, stackNode, pad, LayerType.SoldermaskTop, maskScopeTop, maskExp);
    if (!pad.thruHole) {
      appendPadGeom(ctx, stackNode, pad, LayerType.PastemaskTop, "Paste_Top", pasteExp);
    }
    if (pad.thruHole) {
      appendPadGeom(ctx, stackNode, pad, LayerType.SoldermaskBottom, maskScopeBot, maskExp);
    }
  }

  if (pad.thruHole && pad.drillMm > 0) {
    const did = ctx.edit.nextId("drill_geometry", TableId.DrillGeometry);
    if (pad.slotLenMm > 1e-9) {
      ctx.edit.table("drill_geometry").add({
        id: did,
        drill_name: key,
        drill_type: "2",
        diameter_mm: String(mmToStore(pad.drillMm)),
        slot_width_mm: String(mmToStore(pad.slotLenMm)),
        slot_height_mm: String(mmToStore(pad.drillMm)),
      });
    } else {
      ctx.edit.table("drill_geometry").add({
        id: did,
        drill_name: key,
        drill_type: "1",
        diameter_mm: String(mmToStore(pad.drillMm)),
      });
    }
    ctx.edit.addNode(did, stackNode);
  }
  cache.set(key, stackId);
  return stackId;
}

function padToLocal(
  pad: AltiumPad,
  host: AltiumComp | null,
): { x: number; y: number; rot: number } {
  if (!host) {
    return { x: pad.xMm, y: pad.yMm, rot: pad.angleDeg };
  }
  const dx = pad.xMm - host.xMm;
  const dy = pad.yMm - host.yMm;
  const rad = (-host.angleDeg * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  return {
    x: dx * c - dy * s,
    y: dx * s + dy * c,
    rot: pad.angleDeg - host.angleDeg,
  };
}

export function writePads(ctx: WriteCtx, src: AltiumBoard): void {
  const stackCache = new Map<string, string>();
  const byComp = new Map<number, number[]>();
  for (let i = 0; i < src.pads.length; i++) {
    const pad = src.pads[i]!;
    let ci = pad.compIndex;
    if (ci < 0 || ci >= src.comps.length) ci = -1;
    if (!byComp.has(ci)) byComp.set(ci, []);
    byComp.get(ci)!.push(i);
  }

  let freeCompId = "";
  let freeCompNode = "";
  if (byComp.has(-1)) {
    freeCompId = ctx.board.nextId("component_instance", TableId.ComponentInstance);
    ctx.board.table("component_instance").add({
      id: freeCompId,
      refdes: "*AD_PADS*",
      instance_name: "*AD_PADS*",
      package_name: "AD_FREE_PADS",
      symbol_def_id: "0",
      com_def_id: "0",
      x_mm: "0",
      y_mm: "0",
      angle_deg: "0",
      is_mirrored: "0",
      layer_id: String(LayerType.Conductor1),
      placed_flag: "1",
    });
    freeCompNode = ctx.board.addNode(freeCompId);
    ctx.stats.placeWritten++;
  }

  const topCu: number = LayerType.Conductor1;
  const botCu: number = topCu + ctx.copper - 1;

  for (const [ci, padIdxs] of byComp) {
    let compId = ci < 0 ? freeCompId : ctx.compIdByIndex.get(ci);
    let parentNode = ci < 0 ? freeCompNode : ctx.compNodeByIndex.get(ci);
    if (!compId || !parentNode) continue;

    const host = ci >= 0 && ci < src.comps.length ? src.comps[ci]! : null;
    const symName =
      ci < 0 ? "AD_FREE_PADS" : `AD_${host?.refdes || ci}`;
    const packageName =
      ci < 0 ? symName : host?.pattern?.trim() || symName;

    const symId = ctx.board.nextId("symbol_def", TableId.SymbolDef);
    ctx.board.table("symbol_def").add({
      id: symId,
      footprint_name: packageName,
      package_name: packageName,
      definition_key: symName,
    });
    const symNode = ctx.board.addNode(symId);
    if (ci >= 0) {
      const row = ctx.board
        .rows("component_instance")
        .find((r) => r.id === compId);
      if (row) row.symbol_def_id = symId;
    } else {
      const row = ctx.board
        .rows("component_instance")
        .find((r) => r.id === freeCompId);
      if (row) row.symbol_def_id = symId;
    }

    for (const pi of padIdxs) {
      const pad = src.pads[pi]!;
      const stackId = ensureStack(ctx, stackCache, pad);
      const local = padToLocal(pad, host);
      const pinDefId = ctx.board.nextId("symbol_pin_def", TableId.SymbolPinDef);
      ctx.board.table("symbol_pin_def").add({
        id: pinDefId,
        padstack_def_id: stackId,
        pin_number: pad.name,
        pin_name: pad.name,
        loc_x_mm: String(mmToStore(local.x)),
        loc_y_mm: String(mmToStore(local.y)),
        rotation_deg: String(local.rot),
        padstack_object_type: pad.thruHole ? "2" : "1",
        raw_pin_obj: JSON.stringify({
          padstackName: stackKey(pad),
          widthMm: pad.sizeXMm,
          heightMm: pad.sizeYMm,
        }),
      });
      ctx.board.addNode(pinDefId, symNode);

      const net = resolveNetName(ctx.nets, pad.netName);
      const onBottom = pad.altiumLayer === 32 || (host?.onBottom ?? false);
      let from: number = topCu;
      let to: number = topCu;
      if (pad.thruHole) {
        from = topCu;
        to = botCu;
      } else if (onBottom) {
        from = botCu;
        to = botCu;
      }
      const pinId = ctx.board.nextId("component_pin", TableId.ComponentPin);
      ctx.board.table("component_pin").add({
        id: pinId,
        symbol_pin_def_id: pinDefId,
        net_id: String(net.id || 0),
        abs_x_mm: String(mmToStore(pad.xMm)),
        abs_y_mm: String(mmToStore(pad.yMm)),
        layer_from_id: String(from),
        layer_to_id: String(to),
      });
      ctx.board.addNode(pinId, parentNode);
      ctx.stats.padWritten++;
    }
  }
}