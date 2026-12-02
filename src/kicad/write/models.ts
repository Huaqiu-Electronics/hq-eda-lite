/**
 * KiCad footprint 3D models → component_def.step (ZIP with model.step) + com_def_id.
 * Aligns with V5 KicadModelWrite (path resolve + ZIP bake).
 */
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { KicadBoard, KicadFp, KicadFpModel } from "../types";
import { mmToStore } from "../layers";
import { TBL } from "./ids";
import type { WriteCtx } from "./context";

/** Minimal ZIP store (method 0) with one file entry. */
export function zipStoreFile(entryName: string, data: Buffer): Buffer {
  const name = Buffer.from(entryName, "utf8");
  const crc = crc32(data);
  const local = Buffer.alloc(30 + name.length);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4); // version
  local.writeUInt16LE(0, 6); // flags
  local.writeUInt16LE(0, 8); // method store
  local.writeUInt16LE(0, 10);
  local.writeUInt16LE(0, 12);
  local.writeUInt32LE(crc >>> 0, 14);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(name.length, 26);
  local.writeUInt16LE(0, 28);
  name.copy(local, 30);

  const central = Buffer.alloc(46 + name.length);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(0, 8);
  central.writeUInt16LE(0, 10);
  central.writeUInt16LE(0, 12);
  central.writeUInt16LE(0, 14);
  central.writeUInt32LE(crc >>> 0, 16);
  central.writeUInt32LE(data.length, 20);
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
  end.writeUInt32LE(local.length + data.length, 16);
  end.writeUInt16LE(0, 20);

  return Buffer.concat([local, data, central, end]);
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

function encodeBlobCell(bytes: Buffer): string {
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
    return "";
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
  const expanded = expandVars(pathRaw.trim());
  if (!expanded) return "";
  const boardDir = boardSourcePath ? path.dirname(boardSourcePath) : "";
  const roots = kicad3dRoots();
  const probes: string[] = [];
  for (const cand of stepCandidates(expanded)) {
    probes.push(cand);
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

function firstVisibleModel(fp: KicadFp): KicadFpModel | null {
  for (const m of fp.models) {
    if (!m.hidden && m.pathRaw) return m;
  }
  return null;
}

/**
 * Bake STEP into component_def and link first instance per libId.
 * Also records manufacturing_definitions path metadata (JSON payload).
 */
export function writeModels(ctx: WriteCtx, src?: KicadBoard) {
  const board = src || ctx.src;
  const byLib = new Map<string, { fp: KicadFp; model: KicadFpModel }>();
  for (const fp of board.footprints) {
    if (!fp.libId || byLib.has(fp.libId)) continue;
    const model = firstVisibleModel(fp);
    if (!model) continue;
    byLib.set(fp.libId, { fp, model });
  }
  if (!byLib.size) return;

  const defByKey = new Map<string, string>();
  let baked = 0;
  let skipped = 0;

  for (const [libId, { fp, model }] of byLib) {
    const resolved = resolveModelPath(model.pathRaw, board.sourcePath);
    const rx = model.rotXDeg;
    const ry = model.rotYDeg;
    const rz = model.rotZDeg;
    const defKey = `${resolved || model.pathRaw}|${rx.toFixed(3)}|${ry.toFixed(3)}|${rz.toFixed(3)}|${model.offsetZMm.toFixed(4)}`;

    let defId = defByKey.get(defKey);
    if (!defId) {
      defId = ctx.edit.nextId("component_def", TBL.ComponentDef);
      const row: Record<string, string> = {
        id: defId,
        name: path.basename(resolved || model.pathRaw) || libId,
        rx: String(rx),
        ry: String(ry),
        rz: String(rz),
        dx: "0",
        dy: "0",
        dz: String(model.offsetZMm),
        standoff: "0",
        has_standoff: "0",
        seatZ: "0",
        step: "\\b ",
      };
      let stepByteLen = 0;
      if (resolved) {
        try {
          const stepBytes = fs.readFileSync(resolved);
          stepByteLen = stepBytes.length;
          const zip = zipStoreFile("model.step", stepBytes);
          row.step = encodeBlobCell(zip);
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
          step_bytes: stepByteLen,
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

    // Link first instance of this libId
    const inst = ctx.edit
      .rows("component_instance")
      .find((r) => r.package_name === libId && (!r.com_def_id || r.com_def_id === "0"));
    if (inst) inst.com_def_id = defId;
  }

  ctx.stats.notes.push(
    `3D models: baked=${baked} unresolved/skipped=${skipped}`,
  );
}
