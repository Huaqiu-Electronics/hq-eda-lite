/**
 * KiCad footprint 3D models → component_def.step (ZIP with model.step) + com_def_id.
 * Aligns with V5 KicadModelWrite (path resolve + ZIP bake).
 */
import { deflateRawSync } from "node:zlib";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { KicadBoard } from "../types";
import { mmToStore } from "../layers";
import { TBL } from "./ids";
import type { WriteCtx } from "./context";

/** Minimal ZIP store (method 0) with one file entry. */
export function zipStoreFile(entryName: string, data: Buffer, compress = false): Buffer {
  // 大型装配会为多个局部位姿保存相同模型。写入时使用标准 ZIP deflate 降低内存占用。
  const payload = compress ? deflateRawSync(data, { level: 1 }) : data;
  const method = compress ? 8 : 0;
  const name = Buffer.from(entryName, "utf8");
  const crc = crc32(data);
  const local = Buffer.alloc(30 + name.length);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4); // version
  local.writeUInt16LE(0, 6); // flags
  local.writeUInt16LE(method, 8);
  local.writeUInt16LE(0, 10);
  local.writeUInt16LE(0, 12);
  local.writeUInt32LE(crc >>> 0, 14);
  local.writeUInt32LE(payload.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(name.length, 26);
  local.writeUInt16LE(0, 28);
  name.copy(local, 30);

  const central = Buffer.alloc(46 + name.length);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(0, 8);
  central.writeUInt16LE(method, 10);
  central.writeUInt16LE(0, 12);
  central.writeUInt16LE(0, 14);
  central.writeUInt32LE(crc >>> 0, 16);
  central.writeUInt32LE(payload.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(name.length, 28);
  central.writeUInt16LE(0, 30);
  central.writeUInt16LE(0, 32);
  central.writeUInt16LE(0, 34);
  central.writeUInt16LE(0, 36);
  central.writeUInt32LE(0, 38);
  central.writeUInt32LE(0, 42); // relative offset of local header
  name.copy(central, 46);

  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(local.length + payload.length, 16);
  end.writeUInt16LE(0, 20);

  return Buffer.concat([local, payload, central, end]);
}

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? (0xedb88320 ^ (c >>> 1)) : c >>> 1;
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

export function encodeBlobCell(bytes: Buffer): string {
  return "\\b" + bytes.toString("base64") + " ";
}

const MODEL_ENV_KEYS = [
  "KICAD10_3DMODEL_DIR",
  "KICAD9_3DMODEL_DIR",
  "KICAD8_3DMODEL_DIR",
  "KICAD7_3DMODEL_DIR",
  "KICAD6_3DMODEL_DIR",
  "KICAD_3DMODEL_DIR",
  "KISYS3DMOD",
];

function kicad3dRoots(): string[] {
  const roots: string[] = [];
  for (const k of MODEL_ENV_KEYS) {
    const v = process.env[k];
    if (v && fs.existsSync(v)) roots.push(v);
  }
  const mac =
    "/Applications/KiCad/KiCad.app/Contents/SharedSupport/3dmodels";
  if (fs.existsSync(mac)) roots.push(mac);
  return roots;
}

function expandVars(raw: string): string {
  return raw.replace(/\$\{([^}]+)\}/g, (_, key: string) => {
    if (process.env[key]) return process.env[key]!;
    if (
      key === "KISYS3DMOD" ||
      /3DMODEL_DIR$/i.test(key) ||
      key === "KICAD_3DMODEL_DIR"
    ) {
      const roots = kicad3dRoots();
      if (roots.length) return roots[0];
    }
    return _;
  });
}

function stepCandidates(p: string): string[] {
  const out: string[] = [];
  const lower = p.toLowerCase();
  if (lower.endsWith(".wrl") || lower.endsWith(".wrz")) {
    out.push(p.replace(/\.(wrl|wrz)$/i, ".step"));
    out.push(p.replace(/\.(wrl|wrz)$/i, ".stp"));
  }
  out.push(p);
  if (!lower.endsWith(".step") && !lower.endsWith(".stp")) {
    out.push(p + ".step");
    out.push(p + ".stp");
  }
  return out;
}

/** Resolve KiCad model path to an on-disk STEP/STP file, or "". */
export function resolveModelPath(
  pathRaw: string,
  boardSourcePath: string,
): string {
  const boardDir = boardSourcePath ? path.dirname(boardSourcePath) : "";
  const expanded = expandVars(pathRaw.trim().replace(/^\$\{KIPRJMOD\}/, () => boardDir));
  if (!expanded) return "";
  const roots = kicad3dRoots();
  const probes: string[] = [];
  for (const cand of stepCandidates(expanded)) {
    if (path.isAbsolute(cand)) probes.push(cand);
    if (boardDir && !path.isAbsolute(cand)) {
      probes.push(path.resolve(boardDir, cand));
    }
    const stripped = cand.replace(
      /^\$\{(?:KICAD\d*_?3DMODEL_DIR|KISYS3DMOD|KICAD_3DMODEL_DIR)\}\/?/i,
      "",
    );
    for (const root of roots) {
      probes.push(path.join(root, stripped));
      probes.push(path.join(root, cand));
    }
  }
  for (const p of probes) {
    try {
      if (p && fs.existsSync(p) && fs.statSync(p).isFile()) {
        const low = p.toLowerCase();
        if (low.endsWith(".step") || low.endsWith(".stp")) return p;
        // non-step: try sibling
        for (const sib of stepCandidates(p)) {
          if (sib !== p && fs.existsSync(sib) && fs.statSync(sib).isFile()) {
            return sib;
          }
        }
      }
    } catch {
      /* continue */
    }
  }
  return "";
}

/** 单个实例只有一个 com_def_id。优先选首个可解析的可见模型。 */
export function writeModels(ctx: WriteCtx, board: KicadBoard = ctx.src) {
  const paths = new Map<string, string>();
  const blobs = new Map<string, string>();
  const defByKey = new Map<string, string>();
  const instances = ctx.edit.rows("component_instance");
  let baked = 0;
  let skipped = 0;
  // writeComponents 按源序号追加实例，位号与 libId 都可能重复。
  const first = instances.length - board.footprints.length;
  for (const [index, fp] of board.footprints.entries()) {
    const inst = instances[first + index];
    if (!inst) continue;
    // 主件和附属件各自引用定义，共用实例的板级放置和拾取 ID。
    const parts: { id: string; model_scale?: number[] }[] = [];
    let unresolved = "";
    for (const model of fp.models) {
      if (model.hidden || !model.pathRaw) continue;
      if (!paths.has(model.pathRaw))
        paths.set(model.pathRaw, resolveModelPath(model.pathRaw, board.sourcePath));
      const resolved = paths.get(model.pathRaw)!;
      const libId = fp.libId;
      // 2D 数据库保存 -a，3D 板坐标按 +a 放置。先在封装局部系补回差值，
      // 再由查看器翻底面、绕 Z 旋转。KiCad 的模型偏移本身已是 Y 向上。
      const delta = (fp.onBottom ? 2 : -2) * fp.angleDeg;
      const rad = delta * Math.PI / 180;
      const dx = model.offsetXMm * Math.cos(rad) + model.offsetYMm * Math.sin(rad);
      const dy = model.offsetXMm * Math.sin(rad) - model.offsetYMm * Math.cos(rad);
      const rx = -model.rotXDeg;
      const ry = -model.rotYDeg;
      const rz = (model.rotZDeg + delta) % 360;
      const defKey = JSON.stringify([resolved || model.pathRaw, rx, ry, rz, dx, dy, model.offsetZMm]);
      let defId = defByKey.get(defKey);
      if (!defId) {
        defId = ctx.edit.nextId("component_def", TBL.ComponentDef);
        const row: Record<string, string> = {
          id: defId,
          name: path.basename(resolved || model.pathRaw) || libId,
          rx: String(rx), ry: String(ry), rz: String(rz),
          dx: String(dx), dy: String(dy), dz: String(model.offsetZMm),
          // 零贴装面是显式给出的，保留非中心原点与穿板脚。
          standoff: "0", has_standoff: "1", seatZ: "0",
        };
        let stepByteLen = 0;
        if (resolved) {
          try {
            if (!blobs.has(resolved)) {
              const step = fs.readFileSync(resolved);
              // 来自外部板的路径只能嵌入 STEP 模型。
              if (!step.subarray(0, 512).includes("ISO-10303-21")) throw Error("invalid STEP");
              blobs.set(resolved, encodeBlobCell(zipStoreFile("model.step", step, true)));
            }
            row.step = blobs.get(resolved)!;
            stepByteLen = row.step.length;
            baked++;
          } catch {
            skipped++;
            ctx.stats.notes.push("STEP read failed: " + resolved);
          }
        } else {
          skipped++;
          ctx.stats.notes.push("STEP unresolved: " + model.pathRaw);
        }
        ctx.edit.table("component_def").add(row);

        // Path metadata for tooling (lite uses JSON; V5 uses Qt CBOR).
        const mfgId = randomUUID();
        const payload = {
          id: mfgId,
          name: path.basename(model.pathRaw) || libId,
          footprint_definition_id: "",
          model_path: resolved || model.pathRaw,
          step_storage: "component_def.step",
          transform: {
            translation: {
              x: mmToStore(model.offsetXMm),
              y: mmToStore(model.offsetYMm),
            },
            rotation_deg: rz,
            mirrored: false,
          },
          properties: {
            source: "kicad_model",
            lib_id: libId,
            path_raw: model.pathRaw,
            path_resolved: resolved,
            offset_x_mm: model.offsetXMm,
            offset_y_mm: model.offsetYMm,
            offset_z_mm: model.offsetZMm,
            scale_x: model.scaleX,
            scale_y: model.scaleY,
            scale_z: model.scaleZ,
            rot_x: rx,
            rot_y: ry,
            rot_z: rz,
            encoded_length: stepByteLen,
          },
        };
        ctx.edit.table("manufacturing_definitions").add({
          id: mfgId,
          kind: "Model3DBindingDefinition",
          revision: "0",
          payload_version: "1",
          payload_codec: "json/manufacturing-definition-map",
          data_blob: encodeBlobCell(Buffer.from(JSON.stringify(payload), "utf8")),
        });

        defByKey.set(defKey, defId);
      }

      if (!blobs.has(resolved)) {
        unresolved ||= defId;
        continue;
      }
      // 比例仅作用于模型局部坐标，偏移仍用毫米。
      const scale = [model.scaleX, model.scaleY, model.scaleZ];
      const valid = scale.some(v => v !== 1) && scale.every(v => Number.isFinite(v) && v > 0);
      parts.push({ id: defId, model_scale: valid ? scale : undefined });
    }
    const [primary, ...extra] = parts;
    if (!primary && !unresolved) continue;
    inst.com_def_id = primary?.id || unresolved;
    if (primary?.model_scale || extra.length) {
      try {
        const attrs = JSON.parse(inst.custom_attr_raw || "{}");
        if (attrs && typeof attrs === "object" && !Array.isArray(attrs)) {
          if (primary?.model_scale) attrs.model_scale = primary.model_scale;
          if (extra.length) attrs.model_parts = extra;
          inst.custom_attr_raw = JSON.stringify(attrs);
        }
      } catch {
        // 原样保留旧版非 JSON 属性。
      }
    }
  }

  ctx.stats.notes.push(
    `3D models: baked=${baked} unresolved/skipped=${skipped}`,
  );
}
