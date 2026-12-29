/** 用 KiCad 源工程规则计算铜区。未提供工程时，默认导入不启动 Python。 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** plotDate 指定制造作业的本地公历日期，省略时沿用 KiCad 当天日期。 */
export type RefillZones = boolean | {
  project?: string;
  rules?: string;
  plotDate?: string;
  /** 仅制造重铺可选。saved 将文字与角度均匹配的板级和封装丝印轮廓转为面。 */
  silkText?: "redraw" | "saved";
};

function kicadPython(): string {
  if (process.env.KICAD_PYTHON) return process.env.KICAD_PYTHON;
  const mac = "/Applications/KiCad/KiCad.app/Contents/Frameworks/Python.framework/Versions/3.9/bin/python3";
  if (fs.existsSync(mac)) return mac;
  return "python3";
}

/** 制造导出：有同名工程就重铺。`false` 保留源板缓存。 */
export function gerberRefill(source: string, option?: RefillZones): RefillZones | undefined {
  if (option === false) return undefined;
  if (option) return option;
  return hasKicadProject(source) ? true : undefined;
}

/** 同目录工程，或 kicad-source 里按提交锁定的同名工程。 */
export function hasKicadProject(source: string): boolean {
  const abs = path.resolve(source);
  const dir = path.dirname(abs);
  const stem = path.basename(abs).replace(/\.kicad_pcb$/i, "").replace(/\.kicad_pro$/i, "").replace(/\.pro$/i, "");
  if (fs.existsSync(path.join(dir, stem + ".kicad_pro")) || fs.existsSync(path.join(dir, stem + ".pro")))
    return true;
  const folder = path.join(dir, "kicad-source");
  const index = path.join(folder, stem + ".sources.json");
  if (!fs.existsSync(index)) return false;
  return fs.existsSync(path.join(folder, stem + ".kicad_pro")) || fs.existsSync(path.join(folder, stem + ".pro"));
}

/** 两种导入都在同一同步作用域读完 PCB、工程设置与规则，返回后移除隔离目录。 */
export function withZoneSource<T>(
  source: string, option: RefillZones | undefined, read: (file: string) => T,
  purpose: "edit" | "gerber" = "gerber",
): T {
  if (!option) return read(source);
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "kicad-refill-"));
  try {
    const folder = path.join(scratch, "input");
    // -I 排除工作目录和用户包。所有路径分开传入，禁止通过 shell 拼接执行。
    const args = ["-I", path.join(__dirname, "assets", "refill_zones.py"), source, folder];
    if (purpose === "edit") args.push("--editable");
    if (typeof option === "object") {
      // 显式空串也交给共享脚本拒绝，避免悄悄使用当天日期。
      if (option.plotDate !== undefined) args.push("--plot-date", option.plotDate);
      // 未指定时保留 KiCad 重新排版的默认行为。
      if (option.silkText !== undefined) args.push("--silk-text", option.silkText);
      if (option.project) args.push("--project", path.resolve(option.project));
      if (option.rules) args.push("--rules", path.resolve(option.rules));
    }
    const env = { ...process.env };
    delete env.PYTHONPATH; // 避免加载到另一版本 KiCad 的 pcbnew。
    delete env.PYTHONHOME;
    execFileSync(kicadPython(), args, { stdio: ["ignore", "ignore", "inherit"], env });
    return read(path.join(folder, path.basename(source)));
  } finally {
    // 重铺或解析错误直接向上传播，不回读旧缓存。
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}
