/** Build empty hqpcbx text with all table headers + seeded layers/views. */

import fs from "node:fs";
import path from "node:path";
import { LayerType } from "./layers";

const CONDUCTOR_COLORS: Array<[number, number, number, number]> = [
  [200, 52, 52, 255],
  [77, 127, 196, 255],
  [52, 168, 83, 255],
  [251, 188, 5, 255],
  [156, 39, 176, 255],
  [0, 188, 212, 255],
  [255, 112, 67, 255],
  [121, 85, 72, 255],
];

function candidatePaths(): string[] {
  const here = __dirname;
  return [
    path.resolve(here, "assets/empty_2layer.hqpcbx"),
    path.resolve(here, "../../src/kicad/assets/empty_2layer.hqpcbx"),
    path.resolve(
      here,
      "../../../Samples/Boards/hqpcbx/01_tracks_vias.hqpcbx",
    ),
    path.resolve(
      process.cwd(),
      "src/kicad/assets/empty_2layer.hqpcbx",
    ),
    path.resolve(
      process.cwd(),
      "../Samples/Boards/hqpcbx/01_tracks_vias.hqpcbx",
    ),
  ];
}

function loadTemplate(): string {
  for (const p of candidatePaths()) {
    try {
      if (fs.existsSync(p)) return fs.readFileSync(p, "utf8");
    } catch {
      /* continue */
    }
  }
  // Minimal fallback: headers-only from sibling asset if present.
  const headers = path.resolve(__dirname, "assets/headers_only.hqpcbx");
  if (fs.existsSync(headers)) return fs.readFileSync(headers, "utf8");
  throw new Error("cannot locate hqpcbx template for skeleton");
}

function stripTableRows(text: string, keepSeeded: Set<string>): string {
  const lines = text.split(/\r?\n/);
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line.startsWith("begin:")) {
      const name = line.slice(6).split("|", 1)[0];
      const end = "end:" + name;
      const block: string[] = [line];
      i++;
      while (i < lines.length && lines[i] !== end) {
        block.push(lines[i]);
        i++;
      }
      if (i < lines.length) block.push(lines[i]);
      if (keepSeeded.has(name)) {
        out.push(...block);
      } else {
        out.push(line);
        out.push(end);
      }
      i++;
      continue;
    }
    if (i === 0 || line.startsWith("file:")) out.push(line);
    i++;
  }
  return out.join("\n") + "\n";
}

function replaceTableRows(
  text: string,
  table: string,
  rows: string[],
): string {
  const beginRe = new RegExp(`^begin:${table}\\|.*$`, "m");
  const m = text.match(beginRe);
  if (!m || m.index === undefined) throw new Error("missing table " + table);
  const start = m.index;
  const headerEnd = text.indexOf("\n", start);
  const endTag = `end:${table}`;
  const end = text.indexOf(endTag, headerEnd);
  if (end < 0) throw new Error("missing end for " + table);
  const header = text.slice(start, headerEnd);
  return (
    text.slice(0, start) +
    header +
    "\n" +
    (rows.length ? rows.join("\n") + "\n" : "") +
    text.slice(end)
  );
}

function extractStaticSeedRows(
  text: string,
  table: string,
): { header: string; rows: string[] } {
  const begin = text.indexOf(`begin:${table}|`);
  if (begin < 0) throw new Error("missing " + table);
  const headerEnd = text.indexOf("\n", begin);
  const header = text.slice(begin, headerEnd);
  const end = text.indexOf(`end:${table}`, headerEnd);
  const body = text.slice(headerEnd + 1, end).trimEnd();
  const rows = body ? body.split(/\r?\n/).filter(Boolean) : [];
  return { header, rows };
}

/** Scale conductor 0..copperCount-1; keep non-conductor seeds from template. */
export function buildEmptyHqpcbx(
  copperCount: number,
  _sourcePath?: string,
): string {
  // 必须等于请求导体数。旧逻辑 `+ (n%2)` 把奇数垫成偶数（3→4），
  // Altium 跳过 Internal Plane 后常为奇数信号层：垫出的末层抢走 Bottom 文件名，
  // 真 Bottom 几何留在 Cond{N-1} → B.Cu XOR 数千 mm²（AD077/AD076/AD073）。
  const copper = Math.max(2, copperCount);
  const template = loadTemplate();
  // Keep view/project_meta; rebuild layer_configuration + layer + clear geometry/global/design.
  let text = stripTableRows(
    template,
    new Set(["view_configuration", "project_meta"]),
  );

  const srcCfg = extractStaticSeedRows(template, "layer_configuration");
  const srcLayer = extractStaticSeedRows(template, "layer");

  const nonCuCfg = srcCfg.rows.filter((r) => {
    const id = Number(r.split("|")[0]);
    return Number.isFinite(id) && id >= 1000;
  });
  const nonCuLayer = srcLayer.rows.filter((r) => {
    const parts = r.split("|");
    const lid = Number(parts[1] || 0);
    return Number.isFinite(lid) && lid >= 1000;
  });

  const cfgRows: string[] = [];
  const layerRows: string[] = [];
  // typedId Layer=13 → (13n << 48n)
  let layerLocal = 1n;
  const layerTyped = (local: bigint) =>
    String((13n << 48n) | local);

  for (let i = 0; i < copper; i++) {
    const color = CONDUCTOR_COLORS[i % CONDUCTOR_COLORS.length];
    const name = `Conductor${i + 1}`;
    cfgRows.push(
      [
        String(i),
        name,
        "2",
        "",
        "",
        "5",
        "1",
        "2",
        String(color[0]),
        String(color[1]),
        String(color[2]),
        String(color[3]),
        "1",
      ].join("|"),
    );
    layerRows.push(
      [
        layerTyped(layerLocal++),
        String(i),
        name,
        name,
        "conductor",
        "1",
        String(i),
        "1",
      ].join("|"),
    );
  }
  cfgRows.push(...nonCuCfg);
  // Remap non-conductor layer row ids to continue sequence; keep layer_id values.
  for (const row of nonCuLayer) {
    const parts = row.split("|");
    parts[0] = layerTyped(layerLocal++);
    layerRows.push(parts.join("|"));
  }

  text = replaceTableRows(text, "layer_configuration", cfgRows);
  text = replaceTableRows(text, "layer", layerRows);

  // Clean design / global / project_meta summary.
  text = replaceTableRows(text, "design", [
    `1|Imported|mm|`,
  ]);
  text = replaceTableRows(text, "global", [
    "1||0",
    "2||true",
    "3||true",
    "4||false",
    "5||true",
    "6||true",
    "7||3",
    "17|17|RF-0.2",
    "18|18|RF-0.2",
    "19|19|RF-0.2",
    "20|20|RF-0.2",
    "21|21|RF-0.2",
    "28|ViewGray|false",
    "29|DesignReadOnly|0",
  ]);

  const meta = extractStaticSeedRows(text, "project_meta");
  const metaRows = meta.rows.map((row) => {
    if (row.startsWith("file_summary|")) {
      return `file_summary|${JSON.stringify({
        conductor_layers: copper,
        total_layers: copper + nonCuCfg.length,
        components: 0,
        nets: 0,
        pins: 0,
        vias: 0,
      })}`;
    }
    return row;
  });
  if (!metaRows.some((r) => r.startsWith("schema_version|"))) {
    metaRows.push("schema_version|1.0");
  }
  text = replaceTableRows(text, "project_meta", metaRows);

  // Ensure Board Outline / Keepout1 exist in cfg (from template nonCu).
  void LayerType;
  return text.endsWith("\n") ? text : text + "\n";
}
