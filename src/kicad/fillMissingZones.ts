/** 只补齐启用了填充、但文件里没有任何 filled_polygon 的铜区。已有缓存保持原样。 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { zoneLayerName } from "./scanZoneRules";
import { emptyPt, type KicadBoard, type KicadZone } from "./types";

type MissingFill = { uuid: string; layer: string; pts: [number, number][] };

/** 旧时间戳与 pcbnew 展开后的 UUID 使用同一比较键。 */
function normUuid(value: string): string {
  const text = value.trim().toLowerCase().replace(/[{}]/g, "");
  if (/^[0-9a-f]{1,8}$/.test(text)) {
    return `00000000-0000-0000-0000-${text.padStart(12, "0")}`; // KiCad 把短 tstamp 放在 UUID 低 32 位。
  }
  return text;
}

/** `(fill yes …)` 才是启用填充。禁布区即使带 fill 子树也不铺铜。 */
function fillEnabled(zone: KicadZone): boolean {
  const fill = zone.rules.fill;
  return Array.isArray(fill) && fill[0] === "yes";
}

function missingZones(board: KicadBoard): KicadZone[] {
  return board.zones.filter(zone => !zone.isKeepout && zone.fills.length === 0 && fillEnabled(zone) && !!zone.uuid);
}

function kicadPython(): string {
  if (process.env.KICAD_PYTHON) return process.env.KICAD_PYTHON;
  const mac = "/Applications/KiCad/KiCad.app/Contents/Frameworks/Python.framework/Versions/3.9/bin/python3";
  if (fs.existsSync(mac)) return mac; // 本机 pcbnew 与已安装 KiCad 绑定，不能误用另一套 PYTHONPATH。
  return "python3";
}

/** 制造导入在已有缓存之外，只把缺失缓存补成正式 filled 轮廓。 */
export function materializeMissingZoneFills(board: KicadBoard, pcbPath: string): void {
  const zones = missingZones(board);
  if (!zones.length) return;
  const script = path.join(__dirname, "assets", "fill_missing_zones.py");
  if (!fs.existsSync(script)) throw new Error("missing fill_missing_zones.py");
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "kicad-missing-fill-"));
  const out = path.join(scratch, "fills.json");
  try {
    const env = { ...process.env };
    delete env.PYTHONPATH; // 避免加载到另一版本 KiCad 的 pcbnew。
    delete env.PYTHONHOME;
    execFileSync(kicadPython(), ["-I", script, pcbPath, out, ...zones.map(zone => normUuid(zone.uuid || ""))], {
      stdio: ["ignore", "ignore", "inherit"],
      env,
      timeout: 120_000,
    });
    const parsed = JSON.parse(fs.readFileSync(out, "utf8")) as { fills?: MissingFill[] };
    const byUuid = new Map(zones.map(zone => [normUuid(zone.uuid || ""), zone]));
    for (const fill of parsed.fills || []) {
      const zone = byUuid.get(normUuid(fill.uuid));
      if (!zone || !Array.isArray(fill.pts) || fill.pts.length < 3) continue;
      zone.fills.push({
        layer: zoneLayerName(fill.layer, board), // 与扫描缓存同一物理层名，非标叠层才能命中写出过滤。
        pts: fill.pts.map(([x, y]) => emptyPt(x, y)), // 仍是 KiCad 坐标，后续统一翻转 Y。
      });
    }
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}
