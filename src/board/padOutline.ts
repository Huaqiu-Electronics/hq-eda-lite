import { createHash } from "node:crypto";
import type { Element } from "@xmldom/xmldom";
import { boardError, dbu, numberArg, type Row } from "./boardEdit";
import {
  loadPadGeometryOuterRings,
  writePadGeometryContour,
} from "./padContour";
import {
  directChildren,
  directChild,
  units,
  attr,
  parseFootprintXml,
} from "./footprintXml";
import { segmentDistance, type Point } from "./trackGeometry";

// The converter emits one area Path with absolute M/L/Z commands for a simple copper island.
function outlineShape(pad: Element, scale: number) {
  const symbol = directChild(pad, "ShapeSymbol");
  const shapes = symbol && directChild(symbol, "Shapes");
  const primitive = shapes && directChildren(shapes);
  if (
    !symbol ||
    directChildren(pad).length !== 1 ||
    !primitive ||
    primitive.length !== 1 ||
    directChildren(symbol).some(
      (n) => !["Units", "Extents", "Shapes"].includes(n.tagName),
    ) ||
    directChildren(symbol, "Shapes").length !== 1
  ) {
    throw boardError(400, "expected a ShapeSymbol with one filled contour");
  }
  const path = primitive[0];
  if (
    !["Path", "Polygon"].includes(path.tagName) ||
    directChildren(path).length ||
    !["", "area"].includes((path.getAttribute("Usage") || "").toLowerCase()) ||
    !["", "solid"].includes((path.getAttribute("Fill") || "").toLowerCase()) ||
    [symbol, path].some((el) =>
      ["OriginX", "OriginY", "Rotation", "LineWidth", "StrokeWidth"].some(
        (k) => attr(el, k) !== 0,
      ),
    )
  ) {
    throw boardError(
      400,
      "unsupported ShapeSymbol primitive, stroke or transform",
    );
  }
  return { symbol, path, scale: units(symbol, scale) };
}

export function checkedOutline(input: unknown): Point[] {
  if (!Array.isArray(input) || input.length < 3 || input.length > 1024) {
    throw boardError(400, "a pad outline requires 3 to 1024 vertices");
  }
  // Validate after quantization so the on-disk contour is simple too.
  const pts = input.map((p) => ({
    x: dbu(numberArg(p?.x, "vertex x")),
    y: dbu(numberArg(p?.y, "vertex y")),
  }));
  if (new Set(pts.map((p) => p.x + "," + p.y)).size !== pts.length) {
    throw boardError(400, "duplicate pad outline vertex");
  }
  const n = pts.length;
  let twiceArea = 0;
  for (let i = 0; i < n; i++) {
    const a = pts[i],
      b = pts[(i + 1) % n],
      c = pts[(i + 2) % n];
    twiceArea +=
      (a.x - pts[0].x) * (b.y - pts[0].y) - (a.y - pts[0].y) * (b.x - pts[0].x);
    if (
      (b.x - a.x) * (c.y - b.y) === (b.y - a.y) * (c.x - b.x) &&
      (b.x - a.x) * (c.x - b.x) + (b.y - a.y) * (c.y - b.y) < 0
    ) {
      throw boardError(400, "overlapping adjacent pad outline edges");
    }
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue;
      if (segmentDistance(a, b, pts[j], pts[(j + 1) % n]) === 0)
        throw boardError(400, "self-intersecting pad outline");
    }
  }
  if (!twiceArea) throw boardError(400, "pad outline has zero area");
  return pts;
}

export function parsePadOutline(pad: Element, scale: number) {
  const shape = outlineShape(pad, scale);
  const isPath = shape.path.tagName === "Path";
  const raw = (shape.path.getAttribute(isPath ? "D" : "Points") || "").trim();
  const numeric = /[-+]?(?:\d*\.\d+|\d+\.?\d*)(?:[eE][-+]?\d+)?/g;
  const skeleton = raw.replace(numeric, "#").trim();
  if (
    isPath
      ? !/^M\s*#(?:\s*,\s*|\s+)#(?:\s*L\s*#(?:\s*,\s*|\s+)#){2,}\s*Z$/.test(
          skeleton,
        )
      : !/^#\s*,\s*#(?:\s+#\s*,\s*#){2,}$/.test(skeleton)
  ) {
    throw boardError(400, "expected one closed straight-sided pad contour");
  }
  const values = raw.match(numeric)!.map(Number);
  const pts: Point[] = [];
  for (let i = 0; i < values.length; i += 2)
    pts.push({ x: values[i] * shape.scale, y: values[i + 1] * shape.scale });
  if (
    pts.length > 3 &&
    pts[0].x === pts.at(-1)!.x &&
    pts[0].y === pts.at(-1)!.y
  )
    pts.pop();
  return checkedOutline(pts);
}

export function outlineFields(points: Point[]) {
  const xs = points.map((p) => p.x),
    ys = points.map((p) => p.y);
  return {
    shape_class: "polygon",
    geometry_type: "5",
    width_mm: String(Math.max(...xs) - Math.min(...xs)),
    height_mm: String(Math.max(...ys) - Math.min(...ys)),
    // 点环写入 pad_geometry_contour；此处不再塞 raw outline。
    points,
  };
}

// Native ShapeSymbol records keep their editable drawing in the v5 Graphics exchange format.
function embeddedDrawing(xml: string) {
  const doc = parseFootprintXml("<Footprint>" + xml + "</Footprint>");
  const graphics = directChild(doc, "Graphics");
  if (!graphics || directChildren(doc).length !== 1)
    throw boardError(409, "missing ShapeSymbol Graphics");
  const symbol = doc.ownerDocument.createElement("ShapeSymbol");
  for (const child of directChildren(graphics))
    symbol.appendChild(child.cloneNode(true));
  const pad = doc.ownerDocument.createElement("RegularPad");
  pad.appendChild(symbol);
  return { pad, symbol };
}

export function storedOutline(
  g: Row,
  project?: { rows(name: string): Row[] },
): Point[] | undefined {
  const shape = g.shape_class?.toLowerCase();
  if (!["polygon", "shapesymbol", "shape_symbol", "custom"].includes(shape)) {
    return;
  }
  // Prefer contour tables when the project is available.
  if (project) {
    const ring = loadPadGeometryOuterRings(project).get(String(g.id));
    if (ring && ring.length >= 3) {
      return ring.map((p) => ({ x: p.x, y: p.y }));
    }
  }
  // Legacy ShapeSymbol drawings may still carry outline+xml in raw for editor round-trip.
  if (!g.raw_geom_json) return;
  let raw;
  try {
    raw = JSON.parse(g.raw_geom_json);
  } catch {
    throw boardError(409, "invalid stored pad geometry");
  }
  if (shape !== "polygon") {
    if (!raw?.shapeGraphicsXml || !Array.isArray(raw.outline)) return;
    try {
      const pts = parsePadOutline(embeddedDrawing(raw.shapeGraphicsXml).pad, 1);
      if (
        pts.length !== raw.outline.length ||
        pts.some(
          (p, i) => p.x !== raw.outline[i]?.x || p.y !== raw.outline[i]?.y,
        )
      )
        return;
    } catch {
      return;
    }
  }
  const outline = raw?.outline;
  if (
    !Array.isArray(outline) ||
    outline.length < 3 ||
    !outline.every(
      (p) => Number.isSafeInteger(p?.x) && Number.isSafeInteger(p?.y),
    )
  ) {
    // Contour-only pads: no legacy outline in raw is OK.
    return;
  }
  return outline;
}

export function replaceStoredOutline(
  g: Row,
  points: Point[],
  board?: {
    nextId(table: string, type: number): string;
    table(name: string): { add(row: Record<string, string>): unknown; remove(row: Row): void };
    rows(name: string): Row[];
  },
) {
  if (!storedOutline(g, board)) throw boardError(409, "unsupported stored polygon");
  const dimensions = outlineFields(points);
  g.width_mm = dimensions.width_mm;
  g.height_mm = dimensions.height_mm;
  // Prefer contour tables when the board is available.
  if (board) {
    writePadGeometryContour(board, String(g.id), points, { replace: true });
    // Drop legacy outline pts from raw; keep ShapeSymbol drawing xml if present.
    if (g.raw_geom_json) {
      try {
        const raw = JSON.parse(g.raw_geom_json);
        if (raw?.shapeGraphicsXml) {
          const { pad, symbol } = embeddedDrawing(raw.shapeGraphicsXml);
          writePadOutline(pad, 1, points);
          g.raw_geom_json = JSON.stringify({
            shapeGraphicsXml:
              "<Graphics>" +
              directChildren(symbol)
                .map((n) => n.toString())
                .join("") +
              "</Graphics>",
          });
        } else {
          g.raw_geom_json = "";
        }
      } catch {
        g.raw_geom_json = "";
      }
    }
    return;
  }
  // Legacy path without board handle: keep raw outline for older callers.
  const raw = g.raw_geom_json ? JSON.parse(g.raw_geom_json) : {};
  if (
    Object.keys(raw).some((k) => !["outline", "shapeGraphicsXml"].includes(k))
  ) {
    throw boardError(409, "cannot replace unsupported polygon metadata");
  }
  if (raw.shapeGraphicsXml) {
    const { pad, symbol } = embeddedDrawing(raw.shapeGraphicsXml);
    writePadOutline(pad, 1, points);
    raw.shapeGraphicsXml =
      "<Graphics>" +
      directChildren(symbol)
        .map((n) => n.toString())
        .join("") +
      "</Graphics>";
  }
  g.raw_geom_json = JSON.stringify({ ...raw, outline: points });
}

export function writePadOutline(pad: Element, scale: number, points: Point[]) {
  const shape = outlineShape(pad, scale);
  const coords = points.map((p) => [
    p.x / 1e6 / shape.scale,
    p.y / 1e6 / shape.scale,
  ]);
  if (shape.path.tagName === "Path") {
    shape.path.setAttribute(
      "D",
      coords.map(([x, y], i) => (i ? "L" : "M") + x + " " + y).join(" ") + " Z",
    );
  } else {
    shape.path.setAttribute("Points", coords.map((p) => p.join(",")).join(" "));
  }
  if (
    /^kicad_[0-9a-f]{20}$/.test(shape.symbol.getAttribute("Source") || "") &&
    shape.path.tagName === "Path"
  ) {
    const digest = createHash("sha256")
      .update(shape.path.getAttribute("D")!)
      .digest("hex")
      .slice(0, 20);
    shape.symbol.setAttribute("Source", "kicad_" + digest);
  }
  const extents = directChild(shape.symbol, "Extents");
  if (extents) {
    const xs = coords.map((p) => p[0]),
      ys = coords.map((p) => p[1]);
    const values = {
      MinX: Math.min(...xs),
      MinY: Math.min(...ys),
      Width: Math.max(...xs) - Math.min(...xs),
      Height: Math.max(...ys) - Math.min(...ys),
    };
    for (const [name, value] of Object.entries(values))
      extents.setAttribute(name, String(value));
  }
}
