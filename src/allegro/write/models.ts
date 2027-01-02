import { inflateSync } from "node:zlib";
import type { BoardEdit } from "../../board/boardEdit";
import { TableId } from "../../kicad/write/ids";
import { encodeBlobCell, zipStoreFile } from "../../kicad/write/models";

function stem(s: string) {
  return s.trim().toLowerCase().replace(/^.*[\\/]/, "").replace(/\.(step|stp|psm|dra)$/, "").replace(/-/g, "_");
}

/** 只解压有声明长度的 Cadence step-assembly，限制错误匹配的输出量。 */
function assemblies(data: Buffer, sizes: Set<number>) {
  const result = new Map<number, string>();
  if (!sizes.size) return result;
  const limit = Math.max(...sizes);
  for (let i = data.indexOf(0x78); i >= 0 && sizes.size; i = data.indexOf(0x78, i + 1)) {
    if (![0x9c, 0xda, 0x01].includes(data[i + 1]!)) continue;
    try {
      const xml = inflateSync(data.subarray(i, i + 64 * 1024 * 1024), { maxOutputLength: limit });
      if (!sizes.has(xml.length) || !xml.subarray(0, 8192).includes("<step-assembly")) continue;
      result.set(xml.length, encodeBlobCell(zipStoreFile("model.step", xml, true)));
      sizes.delete(xml.length);
    } catch {
      // 二进制几何字段也可能包含 zlib 魔数。
    }
  }
  return result;
}

/** BRD 中的 STEP 是已三角化的 XML。索引来自同板元数据，不能拿任意相邻压缩流。 */
export function writeModels(edit: BoardEdit, data: Buffer) {
  const meta = [];
  const text = data.toString("latin1");
  // 0x345 是文件记录，0x346 是局部装配参数，两者共享属性头中的父对象 ID。
  const owner = (offset: number, code: number) => {
    // 旧版 16 字节头由放置记录的 next 指向文件记录的 key。
    if (offset >= 16 && data.readUInt16LE(offset - 16) === 3 &&
        data.readUInt16LE(offset - 14) === code && data.readUInt16LE(offset - 4) === 0x68)
      return data.readUInt32LE(offset - (code === 0x346 ? 8 : 12));
    return offset >= 24 && data.readUInt16LE(offset - 22) === code ? data.readUInt32LE(offset - 12) : 0;
  };
  const poses = new Map<number, number[]>();
  for (const m of text.matchAll(/(?:MM|MILS?|INCH),[+\d., -]{6,200}/gi)) {
    const id = owner(m.index, 0x346);
    if (!id) continue;
    const [unit, ...values] = m[0].split(",");
    const scale = unit!.toUpperCase() === "MM" ? 1 : unit!.toUpperCase() === "INCH" ? 25.4 : 0.0254;
    const pose = values.map((v, i) => Number(v) * (i < 3 ? scale : 1));
    if (pose.length === 6 && pose.every(Number.isFinite)) poses.set(id, pose);
  }
  for (const m of text.matchAll(/[ -~]{16,240}/g)) {
    const fields = m[0].split(",");
    const name = fields[0]!;
    const size = Number(fields[7]);
    if (!/\.ste?p$/i.test(name) || !Number.isInteger(size) || size < 32 || size > 128 * 1024 * 1024) continue;
    // VIEW 的 PKG 仅筛选当前视图，不能将其绑定到后续碰巧相邻的 STEP 文件。
    const prefix = text.slice(Math.max(0, m.index - 160), m.index);
    const tag = prefix.lastIndexOf("!PKG=");
    const hint = tag < 0 || prefix.slice(prefix.lastIndexOf("\0", tag) + 1, tag).includes("VIEW=")
      ? "" : prefix.slice(tag + 5);
    const pkg = hint && hint.length < 160 && hint.includes("!") ? stem(hint.split("!")[0]!) : "";
    // 文件记录的三元组是颜色。没有装配属性时沿用模型原点。
    const pose = poses.get(owner(m.index, 0x345));
    meta.push({ name, pkg, size, pose, key: stem(name) });
  }
  const blobs = assemblies(data, new Set(meta.map(m => m.size)));
  const models = meta.filter(m => m.key && blobs.has(m.size));
  const ids = new Map<string, string>();
  let pins: Set<string> | undefined;
  for (const row of edit.rows("component_instance")) {
    const pkg = stem(row.package_name || "");
    if (!pkg) continue;
    // 名称不完全相同时仅接受唯一长名称匹配，短缩写和歧义保留封装体。
    const exact = models.filter(m => m.pkg === pkg);
    const named = models.filter(m => m.key === pkg);
    let candidates = exact.length ? exact : named.length ? named : models.filter(m => Math.min(m.key.length, pkg.length) >= 5 &&
      (m.key.includes(pkg) || pkg.includes(m.key)));
    // 明确的引脚数优先于姿态。SOT23-3 的数字是脚数，C0603-0.8MM 的后缀则是尺寸。
    if (!exact.length && !named.length && candidates.length) {
      const pinSpec = (key: string) => /(?:^|_)(\d+)p(?:_|$)/.exec(key)?.[1] ??
        (pkg === "sot23" ? /(?:^|[ _])sot23_(\d+)(?:_|$)/.exec(key)?.[1] : undefined);
      if (candidates.some(m => pinSpec(m.key))) {
        pins ??= new Set(edit.rows("component_pin").filter(p => p.is_mechanical !== "1").map(p => p.id));
        let count = 0;
        for (const id of edit.children(row.id)) if (pins.has(id)) count++;
        if (count) candidates = candidates.filter(m => !pinSpec(m.key) || Number(pinSpec(m.key)) === count);
      }
      // 独立的首段封装名优先，避免 C0603 被 RESC0603 或 CAPC0603 的片段抢占。
      const prefix = candidates.filter(m => m.key.startsWith(pkg + "_"));
      if (prefix.length) candidates = prefix;
    }
    // BRD 会重复登记同一个模型。不同尺寸或姿态仍应视为歧义。
    const posed = candidates.filter(m => m.pose);
    const hits = new Map((posed.length ? posed : candidates).map(m => [JSON.stringify([m.key, m.size, m.pose]), m]));
    if (hits.size !== 1) continue;
    const [key, m] = [...hits][0]!;
    let id = ids.get(key);
    if (!id) {
      id = edit.nextId("component_def", TableId.ComponentDef);
      const [x, y, z, rx, ry, rz] = m.pose ?? [0, 0, 0, 0, 0, 0];
      edit.table("component_def").add({ id, name: m.name, step: blobs.get(m.size)!,
        dx: String(x), dy: String(y), standoff: String(z), dz: String(z),
        rx: String(rx), ry: String(ry), rz: String(rz),
        has_standoff: "1" });
      edit.addNode(id);
      ids.set(key, id);
    }
    row.com_def_id = id;
  }
}
