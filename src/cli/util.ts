/** CLI 共用：路径、原子写、中间 hqpcbx 生命周期。 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { randomUUID } from "node:crypto";

export function absPath(p: string): string {
  return path.resolve(String(p || "").trim());
}

export function ensureExt(file: string, ext: string, label: string): string {
  const a = absPath(file);
  const want = ext.startsWith(".") ? ext.toLowerCase() : "." + ext.toLowerCase();
  if (path.extname(a).toLowerCase() !== want) {
    throw new Error(`${label} must end with ${want}: ${a}`);
  }
  return a;
}

/** Publish a complete file. A hard link publishes without replacing an existing destination. */
export function writeAtomicFile(
  dest: string, data: string | Buffer | Iterable<string>, overwrite = true,
): void {
  const out = absPath(dest);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const tmp = out + "." + randomUUID() + ".tmp";
  try {
    const fd = fs.openSync(tmp, "wx");
    try {
      // Large text exports may exceed the JavaScript engine's single-string limit.
      const chunks = typeof data === "string" || Buffer.isBuffer(data) ? [data] : data;
      for (const chunk of chunks) fs.writeFileSync(fd, chunk);
    } finally {
      fs.closeSync(fd);
    }
    if (overwrite) fs.renameSync(tmp, out);
    else fs.linkSync(tmp, out);
  } finally {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* ignore */
    }
  }
}

export type IntermediateHqpcbx = {
  path: string;
  keep: boolean;
  cleanup: () => void;
};

/**
 * 解析中间 .hqpcbx：显式路径默认保留；临时路径默认删除。
 */
export function resolveIntermediateHqpcbx(opts: {
  hqpcbx?: string;
  keepHqpcbx?: boolean;
  prefix?: string;
}): IntermediateHqpcbx {
  const explicit = String(opts.hqpcbx || "").trim();
  const hqpcbxPath = explicit
    ? ensureExt(explicit, ".hqpcbx", "hqpcbx")
    : path.join(
        os.tmpdir(),
        (opts.prefix || "hqpcb-lite") + "-" + randomUUID() + ".hqpcbx"
      );
  const keep =
    opts.keepHqpcbx === true ||
    (opts.keepHqpcbx !== false && !!explicit);
  return {
    path: hqpcbxPath,
    keep,
    cleanup: () => {
      if (keep) return;
      try {
        fs.rmSync(hqpcbxPath, { force: true });
      } catch {
        /* ignore */
      }
    },
  };
}

export function assertOverwrite(file: string, overwrite?: boolean, label = "output"): void {
  const a = absPath(file);
  if (!overwrite && fs.existsSync(a)) {
    throw new Error(`${label} exists (pass --overwrite): ${a}`);
  }
}

export function fileVersionToken(file: string): string {
  const st = fs.statSync(file);
  return String(st.mtimeMs) + ":" + st.size;
}
