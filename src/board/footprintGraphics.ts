import { Element } from "@xmldom/xmldom";
import { BoardEdit, boardError, dbu } from "./boardEdit";
import {
  elements,
  directChild,
  directChildren,
  attr,
  layerId,
} from "./footprintXml";

export function addGraphics(
  board: BoardEdit,
  root: Element,
  owner: string,
  unit: number,
  ref: string,
) {
  const info = directChild(root, "FileInfo");
  // This producer writes arc angles and winding in the Venus screen coordinate system.
  const venusArcAngles =
    info && directChild(info, "AppInfo")?.getAttribute("Name") === "kicad-to-venus";
  for (const layer of elements(root, "Layer")) {
    const shapes = directChild(layer, "Shapes") ?? elements(layer, "Shapes")[0];
    if (!shapes) continue;
    const layerName = layer.getAttribute("Name");
    if (layerName === "Keepout/Keepout") {
      throw boardError(400, "unsupported FPT keepout rules");
    }
    const lid = layerId(board, layerName);
    for (const shape of directChildren(shapes)) {
      const x = attr(shape, "OriginX");
      const y = attr(shape, "OriginY");

      if (shape.tagName === "Label") {
        const fontSize = attr(shape, "FontSize", 0);
        const strokeWidth = attr(shape, "StrokeWidth", 0);
        if (fontSize < 0 || strokeWidth < 0) {
          throw boardError(400, "invalid FPT Label size");
        }
        const isDesignator = shape.getAttribute("IsDesignator") === "true";
        const id = board.nextId("graphic_label", 7);
        board.table("graphic_label").add({
          id,
          layer_id: lid,
          text: isDesignator ? ref : shape.getAttribute("Text") || "",
          is_designator: isDesignator ? "1" : "0",
          origin_x_mm: String(dbu(x * unit)),
          origin_y_mm: String(dbu(y * unit)),
          rotation_deg: String(attr(shape, "Rotation", 0)),
          font_size_mm: String(dbu(fontSize * unit)),
          stroke_width_mm: String(dbu(strokeWidth * unit)),
          text_align: shape.getAttribute("TextAlign") || "",
          text_baseline: shape.getAttribute("TextBaseline") || "",
        });
        board.addNode(id, owner);
        continue;
      }

      const usage = shape.getAttribute("Usage");
      let points: number[][];
      if (shape.tagName === "Arc") {
        if (usage === "Area") {
          throw boardError(400, "unsupported Area usage on FPT Arc");
        }
        const radius = attr(shape, "Radius");
        if (!(radius > 0)) {
          throw boardError(400, "invalid FPT arc radius");
        }
        points = ["StartAngle", "EndAngle"].map((k) => {
          const degrees = attr(shape, k) * (venusArcAngles ? -1 : 1);
          const a = (degrees * Math.PI) / 180;
          return [x + radius * Math.cos(a), y + radius * Math.sin(a)];
        });
      } else if (shape.tagName === "Path") {
        points = elements(shape, "Vertex").map((v) => [
          x + attr(v, "X"),
          y + attr(v, "Y"),
        ]);
        if (usage === "Area" && points.length < 3) {
          throw boardError(400, "FPT Area Path requires at least 3 vertices");
        }
      } else if (shape.tagName === "Line") {
        if (usage === "Area") {
          throw boardError(400, "unsupported Area usage on FPT Line");
        }
        points = [
          [x + attr(shape, "X1"), y + attr(shape, "Y1")],
          [x + attr(shape, "X2"), y + attr(shape, "Y2")],
        ];
      } else if (shape.tagName === "Rect") {
        if (attr(shape, "CornerRadius", 0) !== 0) {
          throw boardError(400, "unsupported FPT rounded Rect");
        }
        const rawW = attr(shape, "Width");
        const rawH = attr(shape, "Height");
        if (!(rawW > 0 && rawH > 0)) {
          throw boardError(400, "invalid FPT Rect dimensions");
        }
        const hw = rawW / 2;
        const hh = rawH / 2;
        const rotRad = (attr(shape, "Rotation", 0) * Math.PI) / 180;
        const cos = Math.cos(rotRad);
        const sin = Math.sin(rotRad);
        const corners = [
          [-hw, -hh],
          [hw, -hh],
          [hw, hh],
          [-hw, hh],
        ].map(([lx, ly]) => [
          x + lx * cos - ly * sin,
          y + lx * sin + ly * cos,
        ]);
        points = [...corners, corners[0]];
      } else {
        throw boardError(400, "unsupported FPT layer shape: " + shape.tagName);
      }

      if (points.length < 2) {
        throw boardError(400, "empty FPT path");
      }

      if (usage === "Area") {
        const id = board.nextId("area_figure", 6);
        const data = points.map(([a, b]) => [
          String(dbu(a * unit)),
          String(dbu(b * unit)),
        ]);
        board.table("area_figure").add({
          id,
          geometry_type: "4",
          obj_type: "2",
          is_filled: "1",
          layer_id: lid,
          origin_x_mm: String(dbu(x * unit)),
          origin_y_mm: String(dbu(y * unit)),
        });
        const parent = board.addNode(id, owner);
        const contour = board.nextId("area_figure_contour", 33);
        board
          .table("area_figure_contour")
          .add({ id: contour, area_figure_id: id, contour_type: "1" });
        const cn = board.addNode(contour, parent);
        const last = data[data.length - 1];
        if (data[0][0] !== last[0] || data[0][1] !== last[1]) {
          data.push(data[0]);
        }
        for (let i = 1; i < data.length; i++) {
          const sid = board.nextId("area_figure_segment", 34);
          board.table("area_figure_segment").add({
            id: sid,
            contour_id: contour,
            seq_no: String(i - 1),
            segment_type: "1",
            x1: data[i - 1][0],
            y1: data[i - 1][1],
            x2: data[i][0],
            y2: data[i][1],
          });
          board.addNode(sid, cn);
        }
        continue;
      }

      const lineWidth = attr(shape, "LineWidth", attr(shape, "PathWidth", 0.1));
      if (!(lineWidth >= 0)) {
        throw boardError(400, "invalid FPT line width");
      }
      const id = board.nextId("graphic_path", 8);
      board.table("graphic_path").add({
        id,
        layer_id: lid,
        origin_x_mm: String(dbu(points[0][0] * unit)),
        origin_y_mm: String(dbu(points[0][1] * unit)),
        line_width_mm: String(dbu(lineWidth * unit)),
      });
      const pathNode = board.addNode(id, owner);
      for (let i = 1; i < points.length; i++) {
        const [a, b] = points.slice(i - 1, i + 1);
        const sid = board.nextId("graphic_path_segment", 9);
        board.addNode(sid, pathNode);
        const anticlockwise =
          shape.getAttribute("Anticlockwise") === "true" ||
          shape.getAttribute("Clockwise") === "false";
        const clockwise = venusArcAngles ? anticlockwise : !anticlockwise;
        board.table("graphic_path_segment").add({
          id: sid,
          graphic_path_id: id,
          seq_no: String(i - 1),
          segment_type: shape.tagName === "Arc" ? "2" : "1",
          ...(shape.tagName === "Arc"
            ? {
                cx_mm: String(dbu(x * unit)),
                cy_mm: String(dbu(y * unit)),
                radius_mm: String(dbu(attr(shape, "Radius") * unit)),
                clockwise: clockwise ? "1" : "0",
              }
            : {}),
          x1_mm: String(dbu(a[0] * unit)),
          y1_mm: String(dbu(a[1] * unit)),
          x2_mm: String(dbu(b[0] * unit)),
          y2_mm: String(dbu(b[1] * unit)),
        });
      }
    }
  }
}
