import fs from "node:fs";
import path from "node:path";
import type { Element } from "@xmldom/xmldom";
import { validateFootprintPath } from "../infra/paths";
import { BoardEdit, Row, boardError, dbu } from "./boardEdit";
import { outlineFields, parsePadOutline } from "./padOutline";
import { writePadGeometryContour } from "./padContour";
import { addGraphics } from "./footprintGraphics";
import {
  attr,
  directChild,
  elements,
  layerId,
  optionalAttr,
  parseFootprintXml,
  units,
} from "./footprintXml";
import { footprintViaIds, hasStoredFootprintVias } from "./footprintVias";
import { instantiateSymbol } from "./instantiateSymbol";
import { conductorLayers } from "./layerSpan";
import { convertFootprint } from "../kicadToVenus/index";

export const MAX_FPT_BYTES = 10 * 1024 * 1024;

function normalizeShape(raw: string): { shapeClass: string; geomType: string } {
  if (raw === "circle" || raw === "round") {
    return { shapeClass: "circle", geomType: "2" };
  }
  if (raw === "square" || raw === "rectangle" || raw === "rect") {
    return { shapeClass: "rect", geomType: "1" };
  }
  // 与 kicad write / pinGeometry：3=roundrect 4=oval
  if (raw === "rounded_rectangle" || raw === "roundrect") {
    return { shapeClass: "rounded_rectangle", geomType: "3" };
  }
  if (raw === "oval" || raw === "obround" || raw === "oblong") {
    return { shapeClass: "oval", geomType: "4" };
  }
  throw boardError(400, "unsupported FPT pad shape: " + raw);
}

export function importFootprintXml(
  board: BoardEdit,
  xml: string,
  ref: string,
  fallbackName = "Footprint",
): Row {
  const root = parseFootprintXml(xml);
  const vias = footprintViaIds(root);
  const existing = board
    .rows("symbol_def")
    .find((r) => r.raw_definition === xml && hasStoredFootprintVias(board, r.id, vias));
  if (existing) {
    return instantiateSymbol(board, existing.id, ref);
  }

  const unit = units(root, 1);
  const name =
    (root.getAttribute("Name") || fallbackName).trim() || "Footprint";
  const copper = conductorLayers(board);
  const copperSet = new Set(copper);

  const symbol = board.nextId("symbol_def", 1);
  board.table("symbol_def").add({
    id: symbol,
    footprint_name: name,
    package_name: name,
    raw_definition: xml,
  });
  const symbolNode = board.addNode(symbol);

  const instance = board.nextId("component_instance", 10);
  const part = board.table("component_instance").add({
    id: instance,
    refdes: ref,
    package_name: name,
    symbol_def_id: symbol,
    x_mm: "0",
    y_mm: "0",
    angle_deg: "0",
    is_mirrored: "0",
    layer_id: copper[0] ?? "0",
    placed_flag: "0",
  });
  const owner = board.addNode(instance);

  const stacks = new Map<
    string,
    {
      id: string;
      w: number;
      h: number;
      shape: string;
      drilled: boolean;
      from: string;
      to: string;
    }
  >();

  for (const stack of elements(root, "Padstack")) {
    const stackName = (stack.getAttribute("Name") || "").trim();
    if (!stackName) {
      throw boardError(400, "FPT Padstack missing Name");
    }
    if (stacks.has(stackName)) {
      throw boardError(400, "duplicate FPT Padstack Name: " + stackName);
    }
    const su = units(stack, unit);
    const designs = elements(stack, "DesignLayer");
    if (!designs.length) {
      throw boardError(400, "FPT padstack has no design layer: " + stackName);
    }

    const drillEl = directChild(stack, "Drill") ?? elements(stack, "Drill")[0];
    const hole = elements(stack, "Hole")[0];
    if (drillEl && !hole) {
      throw boardError(400, "FPT Drill missing Hole definition");
    }
    let drillDiaMm = 0;
    let drillType = "0";
    if (hole) {
      const holeType = (hole.getAttribute("Type") || "").trim();
      const finished = attr(hole, "FinishedSize", 0);
      const slotW = optionalAttr(hole, "SlotWidth") ?? 0;
      const slotH = optionalAttr(hole, "SlotLength") ?? optionalAttr(hole, "SlotHeight") ?? 0;
      if (
        holeType.toLowerCase() !== "circle" ||
        !(finished > 0) ||
        slotW > 0 ||
        slotH > 0
      ) {
        throw boardError(400, "unsupported FPT drill geometry");
      }
      const plating = (drillEl?.getAttribute("Plating") || "Plated").trim();
      if (/^nonplated$/i.test(plating)) {
        drillType = "2";
      } else if (/^plated$/i.test(plating)) {
        drillType = "1";
      } else {
        throw boardError(400, "unsupported FPT drill plating: " + plating);
      }
      drillDiaMm = finished * su;
    }

    const designCopperLayers: string[] = [];
    for (const dLayer of designs) {
      const scope = (dLayer.getAttribute("Name") || dLayer.getAttribute("Usage") || "").trim();
      if (/^internal$/i.test(scope)) {
        designCopperLayers.push(...copper.slice(1, -1));
      } else {
        const lid = layerId(board, scope);
        if (!copperSet.has(lid)) {
          throw boardError(400, "FPT DesignLayer must be a copper layer: " + scope);
        }
        designCopperLayers.push(lid);
      }
    }
    const uniqueCopper = [...new Set(designCopperLayers)].sort(
      (a, b) => copper.indexOf(a) - copper.indexOf(b),
    );
    if (!uniqueCopper.length) {
      throw boardError(400, "FPT padstack resolved no copper layers: " + stackName);
    }
    if (hole && uniqueCopper.length < 2) {
      throw boardError(
        400,
        "FPT drilled padstack must span at least two copper layers: " + stackName,
      );
    }
    const from = uniqueCopper[0];
    const to = uniqueCopper[uniqueCopper.length - 1];

    const id = board.nextId("padstack_def", 2);
    board.table("padstack_def").add({
      id,
      padstack_name: stackName,
      unit_name: "mm",
      object_type: hole ? "2" : "1",
      drill_type: drillType,
      layer_from_id: from,
      layer_to_id: to,
      raw_definition: stack.toString(),
    });
    const node = board.addNode(id);

    if (hole) {
      const did = board.nextId("drill_geometry", 4);
      board.table("drill_geometry").add({
        id: did,
        drill_name: stackName,
        drill_type: drillType,
        shape_name: "Circle",
        diameter_mm: String(dbu(drillDiaMm)),
      });
      board.addNode(did, node);
    }

    for (const layer of [...designs, ...elements(stack, "MaskLayer")]) {
      const mask = layer.tagName === "MaskLayer";
      const scope = (layer.getAttribute("Name") || layer.getAttribute("Usage") || "").trim();
      const innerCopper = copper.slice(1, -1);
      const layers = /^internal$/i.test(scope)
        ? (innerCopper.length ? innerCopper : ["-1"])
        : [layerId(board, scope)];

      const padSpecs: Array<{
        pad: Element | undefined;
        padUseType: string;
        required: boolean;
      }> = mask
        ? [
            {
              pad:
                directChild(layer, "Pad") ??
                directChild(layer, "RegularPad") ??
                elements(layer, "Pad")[0],
              padUseType: "1",
              required: true,
            },
          ]
        : [
            {
              pad: directChild(layer, "RegularPad") ?? elements(layer, "RegularPad")[0],
              padUseType: "1",
              required: true,
            },
            { pad: directChild(layer, "ThermalPad"), padUseType: "2", required: false },
            { pad: directChild(layer, "AntiPad"), padUseType: "3", required: false },
            { pad: directChild(layer, "KeepOutPad"), padUseType: "4", required: false },
          ];

      for (const { pad, padUseType, required } of padSpecs) {
        if (!pad) {
          if (required) throw boardError(400, "missing FPT pad geometry");
          continue;
        }
        const rawShape = (pad.getAttribute("Geometry") || "").trim().toLowerCase();
        if (!required && (!rawShape || rawShape === "none")) {
          continue;
        }

        const offX = attr(pad, "OffsetX", 0) * su;
        const offY = attr(pad, "OffsetY", 0) * su;
        const padRot = attr(pad, "Rotation", 0);

        if (!required && rawShape === "flash_symbol") {
          const flashSym =
            directChild(pad, "FlashSymbol") ?? elements(pad, "FlashSymbol")[0];
          if (!flashSym) {
            throw boardError(400, "missing FPT FlashSymbol geometry");
          }
          const fu = units(flashSym, su);
          const flashEl =
            directChild(flashSym, "Flash") ?? elements(flashSym, "Flash")[0];
          const outerDiaMm = flashEl ? attr(flashEl, "OuterDiameter", 0) * fu : 0;
          const dotDiaMm = flashEl ? attr(flashEl, "DotDiameter", 0) * fu : 0;
          const gapMm = flashEl ? attr(flashEl, "Gap", 0) * fu : 0;
          const spokeWidthMm = flashEl ? attr(flashEl, "SpokeWidth", 0) * fu : 0;
          const spokeCount = flashEl ? attr(flashEl, "SpokeCount", 0) : 0;
          const spokeAngle = flashEl ? attr(flashEl, "SpokeAngle", 0) : 0;
          const chamfer = flashSym.getAttribute("Chamfer") === "true";
          const source = (flashSym.getAttribute("Source") || "").trim();
          if (
            outerDiaMm < 0 ||
            dotDiaMm < 0 ||
            gapMm < 0 ||
            spokeWidthMm < 0 ||
            (flashEl && !(outerDiaMm > 0))
          ) {
            throw boardError(400, "invalid FPT FlashSymbol dimensions");
          }
          const flashJson = JSON.stringify({
            source,
            chamfer,
            outerDiameterMm: outerDiaMm,
            dotDiameterMm: dotDiaMm,
            gapMm,
            spokeWidthMm,
            spokeCount,
            spokeAngle,
          });
          const diaDbu = String(dbu(outerDiaMm));
          for (const lid of layers) {
            const gid = board.nextId("pad_geometry", 5);
            board.table("pad_geometry").add({
              id: gid,
              layer_id: lid,
              layer_scope: scope,
              figure_name: source,
              width_mm: diaDbu,
              height_mm: diaDbu,
              diameter_mm: diaDbu,
              offset_x_mm: String(dbu(offX)),
              offset_y_mm: String(dbu(offY)),
              rotation_deg: String(padRot),
              raw_geom_json: flashJson,
              raw_vx_item: pad.toString(),
              geometry_type: "5",
              shape_class: "flash_symbol",
              pad_use_type: padUseType,
            });
            board.addNode(gid, node);
          }
          continue;
        }

        const polygon = rawShape === "shape_symbol" ? outlineFields(parsePadOutline(pad, su)) : undefined;
        const { shapeClass, geomType } = polygon
          ? { shapeClass: polygon.shape_class, geomType: polygon.geometry_type }
          : normalizeShape(rawShape);
        const rawDia = optionalAttr(pad, "Diameter");
        const rawW = optionalAttr(pad, "Width");
        const rawH = optionalAttr(pad, "Height");

        let wMm: number;
        let hMm: number;
        let cornerMm = attr(pad, "CornerRadius", 0) * su;
        if (polygon) {
          wMm = Number(polygon.width_mm) / 1e6;
          hMm = Number(polygon.height_mm) / 1e6;
        } else if (
          !required &&
          rawDia === undefined &&
          rawW === undefined &&
          rawH === undefined
        ) {
          if (cornerMm < 0) {
            throw boardError(400, "invalid FPT pad CornerRadius");
          }
          wMm = 0;
          hMm = 0;
          cornerMm = 0;
        } else {
          if (rawShape === "circle" || rawShape === "round") {
            const d = rawDia ?? rawW;
            if (d === undefined || !(d > 0)) {
              throw boardError(400, "invalid FPT circle pad diameter");
            }
            if (
              (rawW !== undefined && Math.abs(rawW - d) > 1e-9) ||
              (rawH !== undefined && Math.abs(rawH - d) > 1e-9)
            ) {
              throw boardError(400, "FPT circle pad Width/Height must match Diameter");
            }
            wMm = d * su;
            hMm = d * su;
          } else if (rawShape === "square") {
            if (rawW === undefined || !(rawW > 0)) {
              throw boardError(400, "invalid FPT square pad Width");
            }
            if (rawH !== undefined && Math.abs(rawH - rawW) > 1e-9) {
              throw boardError(400, "FPT square pad Width and Height must match");
            }
            wMm = rawW * su;
            hMm = rawW * su;
          } else {
            if (rawW === undefined || rawH === undefined || !(rawW > 0 && rawH > 0)) {
              throw boardError(400, "invalid FPT pad Width/Height");
            }
            wMm = rawW * su;
            hMm = rawH * su;
          }
          if (cornerMm < 0 || cornerMm > Math.min(wMm, hMm) / 2 + 1e-9) {
            throw boardError(400, "invalid FPT pad CornerRadius");
          }
        }

        for (const lid of layers) {
          const gid = board.nextId("pad_geometry", 5);
          board.table("pad_geometry").add({
            id: gid,
            layer_id: lid,
            layer_scope: scope,
            width_mm: String(dbu(wMm)),
            height_mm: String(dbu(hMm)),
            diameter_mm: shapeClass === "circle" ? String(dbu(wMm)) : "0",
            offset_x_mm: String(dbu(offX)),
            offset_y_mm: String(dbu(offY)),
            corner_radius_mm: String(dbu(cornerMm)),
            rotation_deg: String(padRot),
            raw_vx_item: pad.toString(),
            geometry_type: geomType,
            shape_class: shapeClass,
            pad_use_type: padUseType,
          });
          board.addNode(gid, node);
          if (polygon?.points?.length) {
            writePadGeometryContour(board, gid, polygon.points);
          }
        }
        if (!mask && padUseType === "1" && !stacks.has(stackName)) {
          stacks.set(stackName, {
            id, w: wMm, h: hMm, shape: shapeClass, drilled: dbu(drillDiaMm) > 0, from, to,
          });
        }
      }
    }
  }

  for (const pin of [...elements(root, "Pin"), ...vias.keys()]) {
    const viaId = vias.get(pin);
    const rawMech = (
      pin.getAttribute("IsMechanical") ??
      pin.getAttribute("Mechanical") ??
      ""
    )
      .trim()
      .toLowerCase();
    if (rawMech && !["true", "false", "1", "0"].includes(rawMech)) {
      throw boardError(400, "invalid FPT Pin IsMechanical value: " + rawMech);
    }
    const isMechanical = rawMech === "true" || rawMech === "1";
    const isMech = isMechanical ? "1" : "0";
    const pinNumber = viaId ? "" : (pin.getAttribute("Number") || "").trim();
    if (!viaId && !pinNumber && !isMechanical) {
      throw boardError(400, "FPT Pin missing Number");
    }
    const padstackName = (pin.getAttribute("Padstack") || "").trim();
    const s = stacks.get(padstackName);
    if (!s) {
      throw boardError(400, "unknown FPT pin padstack: " + padstackName);
    }
    if (viaId && !s.drilled) {
      throw boardError(400, "FPT Via requires a drilled padstack: " + padstackName);
    }
    const x = String(dbu(attr(pin, "OriginX", 0) * unit));
    const y = String(dbu(attr(pin, "OriginY", 0) * unit));
    const rot = String(attr(pin, "Rotation", 0));
    const pinName = viaId ? "" : (pin.getAttribute("Name") || pinNumber).trim();
    const id = board.nextId("symbol_pin_def", 3);
    board.table("symbol_pin_def").add({
      id,
      padstack_def_id: s.id,
      pin_number: pinNumber,
      pin_name: pinName,
      loc_x_mm: x,
      loc_y_mm: y,
      rotation_deg: rot,
      is_mechanical: isMech,
      raw_pin_obj: JSON.stringify({
        ...(viaId && { isVia: true, viaId }),
        widthMm: s.w,
        heightMm: s.h,
        shape: s.shape,
      }),
    });
    board.addNode(id, symbolNode);

    const pid = board.nextId("component_pin", 11);
    board.table("component_pin").add({
      id: pid,
      symbol_pin_def_id: id,
      net_id: "0",
      abs_x_mm: x,
      abs_y_mm: y,
      layer_from_id: s.from,
      layer_to_id: s.to,
      is_mechanical: isMech,
    });
    board.addNode(pid, owner);
  }

  addGraphics(board, root, owner, unit, ref);
  return part;
}

export function importFootprint(
  board: BoardEdit,
  source: { fpt?: string; fptXml?: string; symbolDefId?: string },
  ref: string,
): Row {
  const cleanRef = ref.trim();
  if (!cleanRef) {
    throw boardError(400, "a non-empty ref is required");
  }

  let symbolId = source.symbolDefId;
  let cleanedPath: string | undefined;
  if (symbolId !== undefined) {
    symbolId = symbolId.trim();
    if (!symbolId) {
      throw boardError(400, "empty symbolDefId");
    }
  } else if (source.fptXml !== undefined) {
    if (Buffer.byteLength(source.fptXml, "utf8") > MAX_FPT_BYTES) {
      throw boardError(400, "FPT XML exceeds 10 MB limit");
    }
  } else {
    const fpt = source.fpt || "";
    if (fpt.startsWith("symbol_def:")) {
      symbolId = fpt.slice("symbol_def:".length).trim();
      if (!symbolId) {
        throw boardError(400, "empty symbol_def id");
      }
    } else {
      try {
        cleanedPath = validateFootprintPath(fpt);
      } catch (error) {
        throw boardError(
          400,
          error instanceof Error ? error.message : String(error),
        );
      }
    }
  }

  if (
    board
      .rows("component_instance")
      .some((r) => r.refdes.toLowerCase() === cleanRef.toLowerCase())
  ) {
    throw boardError(409, "component ref already exists: " + cleanRef);
  }

  if (symbolId !== undefined) {
    const symbol = board.rows("symbol_def").find((row) => row.id === symbolId);
    if (symbol && /<Via[\s/>]/.test(symbol.raw_definition)) {
      const vias = footprintViaIds(parseFootprintXml(symbol.raw_definition));
      if (!hasStoredFootprintVias(board, symbolId, vias)) {
        throw boardError(409, "stored footprint is missing Via definitions; reimport the source FPT");
      }
    }
    return instantiateSymbol(board, symbolId, cleanRef);
  }
  if (source.fptXml !== undefined) {
    return importFootprintXml(board, source.fptXml, cleanRef);
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(cleanedPath!);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") {
      throw boardError(404, "fpt file not found: " + cleanedPath);
    }
    throw error;
  }
  if (!stat.isFile()) {
    throw boardError(400, "fpt path is not a regular file");
  }
  if (stat.size > MAX_FPT_BYTES) {
    throw boardError(400, "fpt file exceeds 10 MB limit");
  }
  const rawText = fs.readFileSync(cleanedPath!, "utf8");
  const fallbackName = path.basename(
    cleanedPath!,
    path.extname(cleanedPath!),
  );
  const xml =
    path.extname(cleanedPath!).toLowerCase() === ".kicad_mod"
      ? convertFootprint(rawText, { lenient: true, lenientCourtyard: true }).xml
      : rawText;
  return importFootprintXml(board, xml, cleanRef, fallbackName);
}
