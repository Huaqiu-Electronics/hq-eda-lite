/** 仅在明确请求时用 KiCad 源工程规则计算铜区。默认导入不依赖 Python。 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type RefillZones = boolean | { project?: string; rules?: string };

/** 两种导入都在同一同步作用域读完 PCB、工程设置与规则，返回后移除隔离目录。 */
export function withZoneSource<T>(source: string, option: RefillZones | undefined, read: (file: string) => T): T {
  if (!option) return read(source);
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "kicad-refill-"));
  try {
    const folder = path.join(scratch, "input");
    // -I 排除工作目录和用户包。所有路径分开传入，禁止通过 shell 拼接执行。
    const args = ["-I", path.join(__dirname, "assets", "refill_zones.py"), source, folder];
    if (typeof option === "object") {
      if (option.project) args.push("--project", path.resolve(option.project));
      if (option.rules) args.push("--rules", path.resolve(option.rules));
    }
    execFileSync(process.env.KICAD_PYTHON || "python3", args, { stdio: ["ignore", "ignore", "inherit"] });
    return read(path.join(folder, path.basename(source)));
  } finally {
    // 重铺或解析错误直接向上传播，不回读旧缓存。
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}
