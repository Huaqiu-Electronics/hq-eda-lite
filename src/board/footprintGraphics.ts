import { Element } from "@xmldom/xmldom";
import { BoardEdit, boardError, dbu } from "./boardEdit";
import {
  elements,
  directChild,
  directChildren,
  attr,
  layerId,
} from "./footprintXml";

function sampleSvgArc(
  x1: number,
  y1: number,
  rxIn: number,
  ryIn: number,
  phiDeg: number,
  largeArc: boolean,
  sweep: boolean,
  x2: number,
  y2: number,
): number[][] {
  let rx = Math.abs(rxIn);
  let ry = Math.abs(ryIn);
  if (!(rx > 0 && ry > 0) || (x1 === x2 && y1 === y2)) {
    return [[x2, y2]];
  }
  const phi = (phiDeg * Math.PI) / 180;
  const cosP = Math.cos(phi);
  const sinP = Math.sin(phi);
  const dx2 = (x1 - x2) / 2;
  const dy2 = (y1 - y2) / 2;
  const x1p = cosP * dx2 + sinP * dy2;
  const y1p = -sinP * dx2 + cosP * dy2;
  const lam = (x1p * x1p) / (rx * rx) + (y1p * y1p) / (ry * ry);
  if (lam > 1) {
    const scale = Math.sqrt(lam);
    rx *= scale;
    ry *= scale;
  }
  const rx2 = rx * rx;
  const ry2 = ry * ry;
  const x1p2 = x1p * x1p;
  const y1p2 = y1p * y1p;
  const denom = rx2 * y1p2 + ry2 * x1p2;
  const ratio = denom > 0 ? Math.max(0, (rx2 * ry2 - rx2 * y1p2 - ry2 * x1p2) / denom) : 0;
  const coef = (largeArc === sweep ? -1 : 1) * Math.sqrt(ratio);
  const cxp = coef * ((rx * y1p) / ry);
  const cyp = coef * (-(ry * x1p) / rx);
  const cx = cosP * cxp - sinP * cyp + (x1 + x2) / 2;
  const cy = sinP * cxp + cosP * cyp + (y1 + y2) / 2;

  const angleVec = (ux: number, uy: number, vx: number, vy: number) => {
    const dot = ux * vx + uy * vy;
    const len = Math.hypot(ux, uy) * Math.hypot(vx, vy);
    const clamped = len > 0 ? Math.max(-1, Math.min(1, dot / len)) : 1;
    return (ux * vy - uy * vx < 0 ? -1 : 1) * Math.acos(clamped);
  };
  const theta1 = angleVec(1, 0, (x1p - cxp) / rx, (y1p - cyp) / ry);
  let dTheta = angleVec(
    (x1p - cxp) / rx,
    (y1p - cyp) / ry,
    (-x1p - cxp) / rx,
    (-y1p - cyp) / ry,
  );
  if (!sweep && dTheta > 0) dTheta -= 2 * Math.PI;
  if (sweep && dTheta < 0) dTheta += 2 * Math.PI;

  const steps = Math.max(4, Math.ceil(Math.abs(dTheta) / (Math.PI / 12)));
  const pts: number[][] = [];
  for (let i = 1; i <= steps; i++) {
    const t = theta1 + dTheta * (i / steps);
    const cosT = Math.cos(t);
    const sinT = Math.sin(t);
    pts.push([
      cx + cosP * rx * cosT - sinP * ry * sinT,
      cy + sinP * rx * cosT + cosP * ry * sinT,
    ]);
  }
  return pts;
}

function parseSvgSubpaths(d: string, ox: number, oy: number): number[][][] {
  const tokens = d.match(/[a-zA-Z]|[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/g) ?? [];
  const subpaths: number[][][] = [];
  let cur: number[][] = [];
  let cx = 0;
  let cy = 0;
  let cmd = "";
  let i = 0;
  const isCmd = (tok: string) => /^[a-zA-Z]$/.test(tok);
  const nextNum = () => {
    const tok = tokens[i++];
    const n = Number(tok);
    if (tok === undefined || !Number.isFinite(n)) {
      throw boardError(400, "invalid FPT Path D data");
    }
    return n;
  };
  const flush = (closeLoop: boolean) => {
    if (!cur.length) return;
    if (closeLoop && cur.length >= 2) {
      const first = cur[0];
      const last = cur[cur.length - 1];
      if (first[0] !== last[0] || first[1] !== last[1]) {
        cur.push([first[0], first[1]]);
      }
    }
    subpaths.push(cur);
    cur = [];
  };

  while (i < tokens.length) {
    if (isCmd(tokens[i])) {
      cmd = tokens[i++];
      if (cmd === "Z" || cmd === "z") {
        flush(true);
        continue;
      }
    }
    if (!cmd) throw boardError(400, "invalid FPT Path D command");
    const rel = cmd === cmd.toLowerCase();
    const upper = cmd.toUpperCase();
    if (upper === "M") {
      flush(false);
      cx = nextNum() + (rel ? cx : 0);
      cy = nextNum() + (rel ? cy : 0);
      cur.push([ox + cx, oy + cy]);
      cmd = rel ? "l" : "L";
    } else if (upper === "L") {
      cx = nextNum() + (rel ? cx : 0);
      cy = nextNum() + (rel ? cy : 0);
      cur.push([ox + cx, oy + cy]);
    } else if (upper === "A") {
      const rx = nextNum();
      const ry = nextNum();
      const rot = nextNum();
      const large = nextNum() !== 0;
      const sweep = nextNum() !== 0;
      const nx = nextNum() + (rel ? cx : 0);
      const ny = nextNum() + (rel ? cy : 0);
      for (const [px, py] of sampleSvgArc(cx, cy, rx, ry, rot, large, sweep, nx, ny)) {
        cur.push([ox + px, oy + py]);
      }
      cx = nx;
      cy = ny;
    } else {
      throw boardError(400, "unsupported FPT Path command: " + cmd);
    }
  }
  flush(false);
  return subpaths;
}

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
      continue;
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
      let subpaths: number[][][];
      if (shape.tagName === "Arc") {
        if (usage === "Area") {
          throw boardError(400, "unsupported Area usage on FPT Arc");
        }
        const radius = attr(shape, "Radius");
        if (!(radius > 0)) {
          throw boardError(400, "invalid FPT arc radius");
        }
        subpaths = [[
          ...["StartAngle", "EndAngle"].map((k) => {
            const degrees = attr(shape, k) * (venusArcAngles ? -1 : 1);
            const a = (degrees * Math.PI) / 180;
            return [x + radius * Math.cos(a), y + radius * Math.sin(a)];
          }),
        ]];
      } else if (shape.tagName === "Circle") {
        const radius = attr(shape, "Radius");
        if (!(radius > 0)) {
          throw boardError(400, "invalid FPT circle radius");
        }
        const steps = 32;
        const ring = Array.from({ length: steps }, (_, i) => {
          const a = (i * 2 * Math.PI) / steps;
          return [x + radius * Math.cos(a), y + radius * Math.sin(a)];
        });
        ring.push([...ring[0]]);
        subpaths = [ring];
      } else if (shape.tagName === "Polygon") {
        const rawPts = (shape.getAttribute("Points") || "").trim();
        if (!rawPts) {
          throw boardError(400, "FPT Polygon requires Points attribute");
        }
        const nums = rawPts.match(/[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/g)?.map(Number) ?? [];
        if (nums.length < 6 || nums.length % 2 !== 0 || nums.some((n) => !Number.isFinite(n))) {
          throw boardError(400, "invalid FPT Polygon Points");
        }
        const ring: number[][] = [];
        for (let k = 0; k < nums.length; k += 2) {
          ring.push([x + nums[k], y + nums[k + 1]]);
        }
        ring.push([...ring[0]]);
        subpaths = [ring];
      } else if (shape.tagName === "Path") {
        const dAttr = (shape.getAttribute("D") || "").trim();
        if (dAttr) {
          subpaths = parseSvgSubpaths(dAttr, x, y);
        } else {
          const pts = elements(shape, "Vertex").map((v) => [
            x + attr(v, "X"),
            y + attr(v, "Y"),
          ]);
          if (usage === "Area" && pts.length < 3) {
            throw boardError(400, "FPT Area Path requires at least 3 vertices");
          }
          subpaths = [pts];
        }
        if (usage === "Area" && subpaths.some((p) => p.length < 3)) {
          throw boardError(400, "FPT Area Path requires at least 3 vertices");
        }
      } else if (shape.tagName === "Line") {
        if (usage === "Area") {
          throw boardError(400, "unsupported Area usage on FPT Line");
        }
        subpaths = [[
          [x + attr(shape, "X1"), y + attr(shape, "Y1")],
          [x + attr(shape, "X2"), y + attr(shape, "Y2")],
        ]];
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
        subpaths = [[...corners, corners[0]]];
      } else {
        throw boardError(400, "unsupported FPT layer shape: " + shape.tagName);
      }

      if (!subpaths.length || subpaths.some((pts) => pts.length < 2)) {
        throw boardError(400, "empty FPT path");
      }

      for (const points of subpaths) {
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
}
