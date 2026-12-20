import { createHash } from "node:crypto";
import { LayerType, dbu, mapKicadLayer } from "../layers";
import { mapLocal } from "../scanUtil";
import type { KicadPad } from "../types";
import {
  TableId,
  WriteCtx,
  addChildNode,
  addRootNode,
  resolveNet,
} from "./context";

function geomTypeOf(shape: string): number {
  const s = shape.toLowerCase();
  if (s === "circle") return 2;
  if (s === "oval") return 4;
  if (s === "roundrect") return 3;
  if (s === "custom") return 5;
  return 1;
}

function padstackKey(pad: KicadPad): string {
  const payload = JSON.stringify([
    pad.attr.toLowerCase(),
    pad.shape.toLowerCase(),
    pad.sizeXMm,
    pad.sizeYMm,
    pad.drillMm,
    pad.drillOval,
    pad.drillXMm,
    pad.drillYMm,
    pad.drillOffsetXMm,
    pad.drillOffsetYMm,
    pad.roundRatio,
    pad.angleDeg,
    pad.hasSolderMaskMargin,
    pad.solderMaskMarginMm,
    pad.customAnchor.toLowerCase(),
    [...pad.layers].sort((a, b) =>
      a.localeCompare(b, undefined, { sensitivity: "base" }),
    ),
    pad.customPts.map((p) => [
      p.xMm,
      p.yMm,
      p.isArc,
      p.cxMm,
      p.cyMm,
      p.radiusMm,
      p.clockwise,
    ]),
  ]);
  return "kicad_" + createHash("sha256").update(payload).digest("hex");
}

function expandPadLayers(
  layers: string[],
  copper: number,
  attr: string,
  copperNames?: readonly string[],
): number[] {
  const out = new Set<number>();
  const first = LayerType.Conductor1;
  const last = first + copper - 1;
  // 与 pcb_io_kicad_sexpr_parser 一致：thru_hole 始终占全部铜层。
  if (attr.trim().toLowerCase() === "thru_hole") {
    for (let i = first; i <= last; i++) out.add(i);
    return [...out].sort((a, b) => a - b);
  }
  for (const raw of layers) {
    const lower = raw.trim().toLowerCase();
    if (lower === "*.cu" || lower === "*.*") {
      for (let i = first; i <= last; i++) out.add(i);
      continue;
    }
    const id = mapKicadLayer(raw.trim(), copper, copperNames);
    if (id !== undefined) out.add(id);
  }
  if (!out.size) {
    const thru =
      attr.toLowerCase().includes("thru") ||
      attr.toLowerCase() === "np_thru_hole";
    if (thru) for (let i = first; i <= last; i++) out.add(i);
    else out.add(first);
  }
  return [...out].sort((a, b) => a - b);
}

function ensurePadstack(ctx: WriteCtx, pad: KicadPad, cache: Map<string, string>): string {
  const key = padstackKey(pad);
  const hit = cache.get(key);
  if (hit) return hit;
  const { edit, copper, copperNames } = ctx;
  const layers = expandPadLayers(pad.layers, copper, pad.attr, copperNames);
  const fromId = layers[0] ?? LayerType.Conductor1;
  const toId = layers[layers.length - 1] ?? fromId;
  const padstackId = edit.nextId("padstack_def", TableId.PadstackDef);
  edit.table("padstack_def").add({
    id: padstackId,
    padstack_name: key,
    definition_key: key,
    unit_name: "mm",
    object_type: "1",
    drill_type: pad.drillMm > 0 ? "1" : "0",
    layer_from_id: String(fromId),
    layer_to_id: String(toId),
    number: pad.number,
    rotation_deg: String(pad.angleDeg),
  });
  const stackNode = addRootNode(edit, padstackId);
  const gType = geomTypeOf(pad.shape);
  const w = dbu(pad.sizeXMm);
  const h = dbu(pad.sizeYMm || pad.sizeXMm);
  const firstL = layers[0] ?? fromId;
  const lastL = layers[layers.length - 1] ?? toId;
  for (const lid of layers) {
    let scope = `Inner_${lid - firstL}`;
    if (lid === firstL) scope = "Begin";
    else if (lid === lastL && lastL !== firstL) scope = "End";
    const geomId = edit.nextId("pad_geometry", TableId.PadGeometry);
    edit.table("pad_geometry").add({
      id: geomId,
      layer_scope: scope,
      layer_id: String(lid),
      pad_use_type: "1",
      geometry_type: String(gType),
      width_mm: String(w),
      height_mm: String(h),
      diameter_mm: gType === 2 ? String(w) : "",
      corner_radius_mm:
        gType === 3
          ? String(dbu(Math.min(pad.sizeXMm, pad.sizeYMm) * pad.roundRatio))
          : "",
      offset_x_mm: String(dbu(pad.drillOffsetXMm)),
      offset_y_mm: String(dbu(pad.drillOffsetYMm)),
      rotation_deg: String(pad.angleDeg),
    });
    addChildNode(edit, geomId, stackNode);
  }
  if (pad.hasSolderMaskMargin) {
    const margin = pad.solderMaskMarginMm;
    const mw = dbu(pad.sizeXMm + 2 * margin);
    const mh = dbu((pad.sizeYMm || pad.sizeXMm) + 2 * margin);
    for (const maskId of [LayerType.SoldermaskTop, LayerType.SoldermaskBottom]) {
      const geomId = edit.nextId("pad_geometry", TableId.PadGeometry);
      edit.table("pad_geometry").add({
        id: geomId,
        layer_scope:
          maskId === LayerType.SoldermaskTop
            ? "SoldermaskTop"
            : "SoldermaskBottom",
        layer_id: String(maskId),
        pad_use_type: "2",
        geometry_type: String(gType === 2 ? 2 : 3),
        width_mm: String(mw),
        height_mm: String(mh),
        diameter_mm: gType === 2 ? String(mw) : "",
        corner_radius_mm: margin > 0 ? String(dbu(margin)) : "",
      });
      addChildNode(edit, geomId, stackNode);
    }
  }
  if (pad.drillMm > 0) {
    const drillId = edit.nextId("drill_geometry", TableId.DrillGeometry);
    edit.table("drill_geometry").add({
      id: drillId,
      drill_name: key,
      drill_type: pad.drillOval ? "2" : "1",
      diameter_mm: String(dbu(pad.drillMm)),
      slot_width_mm: pad.drillOval ? String(dbu(pad.drillXMm)) : "",
      slot_height_mm: pad.drillOval ? String(dbu(pad.drillYMm)) : "",
    });
    addChildNode(edit, drillId, stackNode);
  }
  cache.set(key, padstackId);
  return padstackId;
}

export function writePads(ctx: WriteCtx): void {
  const { src: board, edit, copper, nets, parentByRef, compByRef, stats } = ctx;
  const stackCache = new Map<string, string>();
  let pinInstCount = 0;
  const modelsSkipped = board.footprints.reduce(
    (n, fp) => n + fp.models.length,
    0,
  );

  board.footprints.forEach((fp, fpIndex) => {
    const instanceKey = "\x1finstance:" + fpIndex;
    const parentNode =
      parentByRef.get(instanceKey) ?? parentByRef.get(fp.refdes);
    const comp = compByRef.get(String(fpIndex));
    if (!parentNode || !comp) return;

    const symbolId = edit.nextId("symbol_def", TableId.SymbolDef);
    edit.table("symbol_def").add({
      id: symbolId,
      footprint_name: fp.libId,
      package_name: fp.libId,
      definition_key: `${fp.libId}#${fpIndex}`,
    });
    const symbolNode = addRootNode(edit, symbolId);
    comp.symbolDefId = symbolId;
    const compRow = edit
      .table("component_instance")
      .rows.find((r) => r.id === comp.id);
    if (compRow) compRow.symbol_def_id = symbolId;

    if (fp.models.length) {
      const model = fp.models[0];
      const defId = edit.nextId("component_def", TableId.ComponentDef);
      edit.table("component_def").add({
        id: defId,
        name: model.pathRaw,
        rx: String(model.rotXDeg),
        ry: String(model.rotYDeg),
        rz: String(model.rotZDeg),
        dx: String(model.offsetXMm),
        dy: String(model.offsetYMm),
        dz: String(model.offsetZMm),
      });
      if (compRow) compRow.com_def_id = defId;
    }

    for (const pad of fp.pads) {
      const padstackId = ensurePadstack(ctx, pad, stackCache);
      const pinDefId = edit.nextId("symbol_pin_def", TableId.SymbolPinDef);
      edit.table("symbol_pin_def").add({
        id: pinDefId,
        padstack_def_id: padstackId,
        pin_number: pad.number,
        pin_name: pad.number,
        loc_x_mm: String(dbu(pad.xMm)),
        loc_y_mm: String(dbu(pad.yMm)),
        rotation_deg: String(pad.angleDeg),
        offset_x_mm: String(dbu(pad.drillOffsetXMm)),
        offset_y_mm: String(dbu(pad.drillOffsetYMm)),
        is_mirrored: fp.onBottom ? "1" : "",
        // 仅 np_thru_hole；空编号 thru_hole 仍是 PTH（勿当机械孔跳铜）。
        is_mechanical: pad.attr.toLowerCase() === "np_thru_hole" ? "1" : "",
        padstack_object_type: "1",
      });
      addChildNode(edit, pinDefId, symbolNode);

      const world = mapLocal(
        pad.xMm,
        pad.yMm,
        fp.xMm,
        fp.yMm,
        fp.angleDeg,
        false,
      );
      const { netId } = pad.netName.trim()
        ? { netId: nets.netIdByName.get(pad.netName.trim()) ?? 0 }
        : resolveNet(pad.netId, nets);
      const layers = expandPadLayers(pad.layers, copper, pad.attr);
      const pinId = edit.nextId("component_pin", TableId.ComponentPin);
      edit.table("component_pin").add({
        id: pinId,
        symbol_pin_def_id: pinDefId,
        net_id: netId > 0 ? String(netId) : "",
        abs_x_mm: String(dbu(world.x)),
        abs_y_mm: String(dbu(world.y)),
        layer_from_id: String(layers[0] ?? LayerType.Conductor1),
        layer_to_id: String(layers[layers.length - 1] ?? layers[0] ?? 0),
        is_mechanical: pad.attr.toLowerCase() === "np_thru_hole" ? "1" : "",
      });
      addChildNode(edit, pinId, parentNode);
      pinInstCount++;
    }
  });

  stats.padWritten = pinInstCount;
  stats.notes.push(
    `焊盘实例 ${pinInstCount}；padstack 去重 ${stackCache.size}。`,
  );
  if (modelsSkipped) {
    stats.notes.push(
      `3D 模型 ${modelsSkipped} 个：仅绑定 component_def 路径字段，未烘焙 STEP。`,
    );
  }
}
