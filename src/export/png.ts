/**
 * 工程 → libgerbv 几何 → PNG（区域/DPI/多层 zIndex/层色）。
 * 选层用 layer（layer_stack.layer_name，否则 logical_layer_name），不用 layer_id。
 */
import path from "path";
import { loadProject, type ProjectTables } from "../../orm";
import { loadGerbvNative, type GerbvPngExportOpts } from "./gerbvNative";
import {
  inch,
  projectToGerbvLayers,
  type GerbvBuiltLayer,
  type LayerKind,
} from "./toGerbv";

export interface PngLayerSpec {
  /** 层名：layer_stack.layer_name 或 logical_layer_name */
  layer?: string;
  kind?: LayerKind;
  color?: string;
  /** 叠放顺序：小的在下；默认按 kind */
  zIndex?: number;
}

/**
 * 相对 js-gerbv 默认画布宽（{@link BASE_PNG_WIDTH}）的放大倍数。
 * 默认 10 → 输出约 8000px 宽（未指定 dpi/width 时）。
 */
export const DEFAULT_PNG_SCALE = 10;
/** scale=1 时的目标宽度（与 js-gerbv 无 dpi 时默认一致） */
export const BASE_PNG_WIDTH = 800;

export interface PngExportOpts {
  /** mm；与板坐标一致。不传则按几何 bbox */
  region?:
    | { minX: number; minY: number; maxX: number; maxY: number }
    | { x: number; y: number; width: number; height: number };
  /**
   * 放大倍率，默认 10（相对 {@link BASE_PNG_WIDTH} 的倍数）。
   * 未指定 `dpi`/`width` 时：`width = 800 × scale`。
   */
  scale?: number;
  /** 显式 DPI；若设置则优先生效（不再用 scale 换算） */
  dpi?: number;
  width?: number;
  height?: number;
  padding?: number;
  background?: string;
  /**
   * 要导出的层。省略 = 全部。
   * - 对象：`[{ layer: "Conductor1", color, zIndex }]`
   * - 或纯名：`["Conductor1", "Silkscreen Top"]`
   */
  layers?: Array<PngLayerSpec | string>;
}

export interface PngExportResult {
  png: Buffer;
  layerCount: number;
  layers: string[];
}

const DEFAULT_COLOR: Record<LayerKind, string> = {
  mask: "#1b4332",
  copper: "#d4b21a",
  silk: "#f0f0f0",
  outline: "#4cc9f0",
  other: "#9aa5b1",
};

const DEFAULT_Z: Record<LayerKind, number> = {
  mask: 0,
  copper: 10,
  silk: 20,
  outline: 30,
  other: 15,
};

function normKey(s: string): string {
  return String(s || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "");
}

function regionMmToInch(
  region: NonNullable<PngExportOpts["region"]>
): GerbvPngExportOpts["region"] {
  if ("minX" in region) {
    return {
      minX: inch(region.minX),
      minY: inch(region.minY),
      maxX: inch(region.maxX),
      maxY: inch(region.maxY),
    };
  }
  return {
    x: inch(region.x),
    y: inch(region.y),
    width: inch(region.width),
    height: inch(region.height),
  };
}

function findByLayerName(
  built: GerbvBuiltLayer[],
  key: string
): GerbvBuiltLayer | undefined {
  const k = normKey(key);
  if (!k) return undefined;
  return (
    built.find((L) => normKey(L.alias) === k) ||
    built.find((L) => normKey(L.name) === k)
  );
}

function normalizeSpecs(
  layers: Array<PngLayerSpec | string> | undefined,
  built: GerbvBuiltLayer[]
): PngLayerSpec[] {
  if (!layers || !layers.length) {
    return built.map((L) => ({ layer: L.alias }));
  }
  return layers.map((item) => {
    if (typeof item === "string") return { layer: item };
    return item;
  });
}

function pickLayers(
  built: GerbvBuiltLayer[],
  opts: PngExportOpts
): Array<{ layer: GerbvBuiltLayer; color: string; zIndex: number }> {
  const specs = normalizeSpecs(opts.layers, built);
  const out: Array<{ layer: GerbvBuiltLayer; color: string; zIndex: number }> =
    [];
  const missing: string[] = [];
  for (const s of specs) {
    let hit: GerbvBuiltLayer | undefined;
    const key = s.layer || "";
    if (key) {
      hit = findByLayerName(built, key);
    } else if (s.kind) {
      hit = built.find((L) => L.kind === s.kind);
    }
    if (!hit) {
      missing.push(key || String(s.kind || "?"));
      continue;
    }
    out.push({
      layer: hit,
      color: s.color || DEFAULT_COLOR[hit.kind],
      zIndex: typeof s.zIndex === "number" ? s.zIndex : DEFAULT_Z[hit.kind],
    });
  }
  if (!out.length) {
    const available = built.map((L) => L.alias).join(", ");
    throw new Error(
      "png: no matching layers (layer=" +
        missing.join(",") +
        "); available: " +
        available
    );
  }
  return out;
}

/**
 * @param boardPath .hqpcbx / .hqpcb
 */
function exportProjectPng(
  boardPath: string,
  opts: PngExportOpts = {},
  workingProject?: ProjectTables
): PngExportResult {
  const abs = path.resolve(boardPath);
  const proj = workingProject ?? loadProject(abs);
  const built = projectToGerbvLayers(proj);
  if (!built.layers.length) {
    throw new Error("png: no geometry exported from project");
  }

  const gerbv = loadGerbvNative();
  const picked = pickLayers(built.layers, opts);

  for (const p of picked) {
    if (typeof p.layer.image.setLayerColor === "function") {
      p.layer.image.setLayerColor(p.color);
    }
    p.layer.image.zIndex = p.zIndex;
  }

  const scale =
    typeof opts.scale === "number" && opts.scale > 0
      ? opts.scale
      : DEFAULT_PNG_SCALE;

  const pngOpts: GerbvPngExportOpts = {
    // padding 随倍率放大，避免高分辨率下边距过窄
    padding:
      typeof opts.padding === "number"
        ? opts.padding
        : Math.max(16, Math.round(8 * scale)),
    background: opts.background ?? "#0b132b",
  };
  if (typeof opts.dpi === "number" && opts.dpi > 0) {
    pngOpts.dpi = opts.dpi;
  } else if (typeof opts.width === "number" && opts.width > 0) {
    pngOpts.width = opts.width;
  } else {
    // scale=1 → 800px；scale=10 → 8000px（相对默认画布放大 10 倍）
    pngOpts.width = Math.round(BASE_PNG_WIDTH * scale);
  }
  if (typeof opts.height === "number" && opts.height > 0) {
    pngOpts.height = opts.height;
  }
  if (opts.region) pngOpts.region = regionMmToInch(opts.region);

  let png: Buffer;
  if (picked.length === 1 && typeof picked[0].layer.image.exportPng === "function") {
    png = picked[0].layer.image.exportPng({
      ...pngOpts,
      foreground: picked[0].color,
    });
  } else if (typeof gerbv.exportPngLayers === "function") {
    png = gerbv.exportPngLayers(
      picked.map((p) => ({ image: p.layer.image, zIndex: p.zIndex })),
      pngOpts
    );
  } else {
    throw new Error(
      "js-gerbv exportPngLayers unavailable — upgrade @huaqiu/js-gerbv"
    );
  }

  if (!png || !png.length || png[0] !== 0x89) {
    throw new Error("png: export failed or not a PNG");
  }

  return {
    png: Buffer.from(png),
    layerCount: picked.length,
    layers: picked.map((p) => p.layer.alias),
  };
}

export { exportProjectPng, DEFAULT_COLOR, DEFAULT_Z };
