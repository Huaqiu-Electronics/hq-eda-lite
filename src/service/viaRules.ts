import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { boardError } from "../board/boardEdit";
import { ConstraintsService, GlobalKeyType } from "./ConstraintsService";
import { DesignRuleService } from "./DesignRuleService";
import { ruleLayers } from "./trackWidthRules";
import { createViaPadstack, saveViaPsk, parseCircularPsk, type ViaPadstack } from "./viaPadstacks";

type BlindVia = { id: string; name: string; padstack: string; from: string; to: string };
type PadstackSpace = { id: string; padstack1: string; padstack2: string; clearance: number };
const padPair = (row: PadstackSpace) => JSON.stringify([row.padstack1, row.padstack2].sort());
const blindValue = (row: BlindVia) => JSON.stringify([row.name, row.padstack, row.from, row.to]);

/** 将 Service 的删除事务嵌入当前工程草稿事务。 */
class ViaRuleService extends DesignRuleService {
  _begin(db: DatabaseSync) {
    db.exec("SAVEPOINT lite_remove_padstack");
    return true;
  }
  _commit(db: DatabaseSync) {
    db.exec("RELEASE lite_remove_padstack");
    return true;
  }
  _rollback(db: DatabaseSync) {
    db.exec("ROLLBACK TO lite_remove_padstack; RELEASE lite_remove_padstack");
  }
}

/** 读取 Via 页的规则数据，层编号使用与焊盘栈一致的工程 layer_id。 */
export function readViaRules(db: DatabaseSync, readOnly: boolean) {
  const service = new DesignRuleService(db);
  const padstackNames = service.getAllPadStacks();
  const viaNames = service.getAllVias();
  const defaultVia = service.getDefaultVia();
  const bbVias: BlindVia[] = (service.getAllBBVias() as Record<string, unknown>[]).map((row) => ({
    id: String(row.id), name: String(row.name), padstack: String(row.padstackName), from: String(row.start), to: String(row.end),
  }));
  const spaces: PadstackSpace[] = (service.getAllViaSpaces() as Record<string, unknown>[]).map((row) => ({
    id: String(row.id), padstack1: String(row.padstack1), padstack2: String(row.padstack2), clearance: Number(row.clearance),
  }));
  const layers = ruleLayers(db);
  // Qualified 列表和焊盘栈定义分开管理，移除资格后应能重新选用原定义。
  const definitions = db.prepare("SELECT padstack_name,layer_from_id,layer_to_id,object_type,usage_raw FROM padstack_def WHERE padstack_name <> '' ORDER BY id")
    .all().map(row => ({ name: String(row.padstack_name), from: String(row.layer_from_id), to: String(row.layer_to_id),
      type: Number(row.object_type), usage: String(row.usage_raw) }));
  const revision = createHash("sha256").update(JSON.stringify([padstackNames, viaNames, defaultVia, bbVias, spaces, layers, definitions])).digest("hex");
  return { padstackNames, viaNames, defaultVia, bbVias, spaces, layers, definitions, revision, readOnly,
    savesToDraft: true, managesPadstacks: true, importsCircularPsk: true, deletesPadstacks: true };
}

/** 在调用方事务内应用 Via 草稿，并逐项核对 Service 实际写入。 */
export function applyViaRules(db: DatabaseSync, payload: unknown) {
  const before = readViaRules(db, false);
  const request = payload as (typeof before & { newPads?: ViaPadstack[]; newPsk?: { name: string; text: string }[] }) | null;
  if (request?.revision !== before.revision) throw boardError(409, "Via 规则已变化，请重新读取");
  const newPads = request.newPads ?? [], newPsk = request.newPsk ?? [];
  if (!Array.isArray(newPads) || !Array.isArray(newPsk) || newPads.length + newPsk.length > 100)
    throw boardError(400, "待创建焊盘栈列表无效");
  // 手工新增只接受名称和两个毫米尺寸。PSK 始终从用户选择的文本重新解析。
  const created = [
    ...newPads.map((pad) => ({ name: pad?.name, diameter: pad?.diameter, drill: pad?.drill })),
    ...newPsk.map((item) => {
      const pad = parseCircularPsk(item?.text);
      if (pad.name !== item.name) throw boardError(400, "PSK 定义名称已变化");
      return pad;
    }),
  ];
  const { viaNames, defaultVia, bbVias, spaces, padstackNames } = request;
  const knownPads = new Set(before.definitions.map(row => row.name));
  const staged = new Set<string>();
  for (const pad of created) {
    if (staged.has(pad.name) || (!("xml" in pad) && knownPads.has(pad.name))) throw boardError(400, "焊盘栈名称已存在");
    staged.add(pad.name);
    knownPads.add(pad.name);
  }
  if (!Array.isArray(padstackNames) ||
      new Set(padstackNames).size !== padstackNames.length || padstackNames.some((name) => !knownPads.has(name)) ||
      created.some((pad) => !padstackNames.includes(pad.name)))
    throw boardError(400, "焊盘栈列表有重复或未经确认的名称");
  const pads = new Set(padstackNames);
  const removedPads = before.padstackNames.filter((name) => !pads.has(name));
  const layers = new Set(before.layers.map((layer) => layer.id));
  if (!Array.isArray(viaNames) || new Set(viaNames).size !== viaNames.length || viaNames.some((name) => !pads.has(name)) ||
      typeof defaultVia !== "string" || (viaNames.length ? !viaNames.includes(defaultVia) : defaultVia !== "") ||
      !Array.isArray(bbVias) || !Array.isArray(spaces)) throw boardError(400, "Via 规则草稿无效");
  const existingBlind = new Map(before.bbVias.map((row) => [row.id, row]));
  const existingSpaces = new Map(before.spaces.map((row) => [padPair(row), row]));
  const names = new Set<string>();
  const ids = new Set<string>();
  for (const row of bbVias) {
    if (!row || typeof row.id !== "string" || ids.has(row.id) || typeof row.name !== "string" ||
        !row.name.trim() || row.name !== row.name.trim() || row.name.length > 128 || /[\r\n]/.test(row.name) ||
        names.has(row.name) || !pads.has(row.padstack) || !layers.has(row.from) || !layers.has(row.to) ||
        Number(row.from) >= Number(row.to)) throw boardError(400, "盲埋孔名称、焊盘栈或起止层无效");
    ids.add(row.id);
    names.add(row.name);
  }
  const pairs = new Set<string>();
  for (const row of spaces) {
    if (!row || !pads.has(row.padstack1) || !pads.has(row.padstack2) ||
        !Number.isFinite(row.clearance) || row.clearance < 0 || pairs.has(padPair(row)))
      throw boardError(400, "焊盘栈间距无效或重复");
    pairs.add(padPair(row));
  }
  const constraints = new ConstraintsService(db);
  const references = [...constraints.getNetRecordPOs(), ...constraints.getNetClassRecordPOs(),
    ...constraints.getNetGroupRecordPOs(), ...constraints.getDiffPairRecordPOs()] as { defaultvia?: string }[];
  // 即使保留定义，取消 Via 资格也会影响网络的 defaultvia 引用。
  const removed = new Set([...removedPads, ...before.viaNames, ...before.bbVias.map((row) => row.name)]
    .filter((name) => !viaNames.includes(name)));
  if (references.some((row) => row.defaultvia && removed.has(row.defaultvia)))
    throw boardError(409, "过孔正在被网络约束使用，请先解除引用");

  const service = new ViaRuleService(db);
  // 盲埋孔、手工通孔与 PSK 均从同一层快照取得真实层号。
  const padLayers = before.layers.map(row => Number(row.id));
  for (const pad of created) {
    if ("xml" in pad) saveViaPsk(db, pad, before.layers);
    else createViaPadstack(db, pad, padLayers);
  }
  for (const name of pads) if (!before.padstackNames.includes(name)) service.addPadStack(name);
  for (const name of before.viaNames) if (!viaNames.includes(name)) service.deleteVia(name);
  for (const name of viaNames) if (!before.viaNames.includes(name)) service.addVia(name);
  if (defaultVia !== before.defaultVia) {
    const id = GlobalKeyType.eDesignruleDefaultVia;
    if (!defaultVia) {
      // Service 的 setter 只接受合格过孔名，移除最后一项时清空已有设置。
      db.prepare("UPDATE global SET value = '' WHERE id = ?").run(id);
    } else {
      db.prepare("INSERT OR IGNORE INTO global (id, key, value) VALUES (?, ?, '')").run(id, String(id));
      service.setDefaultVia(defaultVia);
    }
  }
  const desiredBlind = new Map(bbVias.map((row) => [row.id, row]));
  for (const old of before.bbVias) {
    if (desiredBlind.get(old.id)?.name !== old.name) service.deleteBBVia(old.name);
  }
  for (const row of bbVias) {
    const old = existingBlind.get(row.id);
    if (old?.name !== row.name) service.addBBVia(row.name, row.padstack, Number(row.from), Number(row.to));
    else if (blindValue(old) !== blindValue(row)) service.updateBBVia(row.name, row.padstack, Number(row.from), Number(row.to));
  }
  for (const [pair, row] of existingSpaces) if (!pairs.has(pair)) service.deleteViaSpace(row.padstack1, row.padstack2);
  for (const row of spaces) {
    const old = existingSpaces.get(padPair(row));
    if (!old) service.addViaSpace(row.padstack1, row.padstack2, row.clearance);
    else if (old.clearance !== row.clearance) service.updateViaSpace(row.padstack1, row.padstack2, row.clearance);
  }
  for (const name of removedPads) service.deletePadStack(name);
  const after = readViaRules(db, false);
  const sorted = (values: string[]) => JSON.stringify(values.slice().sort());
  const spaceValue = (row: PadstackSpace) => JSON.stringify([padPair(row), row.clearance]);
  if (after.defaultVia !== defaultVia || sorted(after.padstackNames) !== sorted([...pads]) ||
      sorted(after.viaNames) !== sorted(viaNames) ||
      sorted(after.bbVias.map(blindValue)) !== sorted(bbVias.map(blindValue)) ||
      sorted(after.spaces.map(spaceValue)) !== sorted(spaces.map(spaceValue)))
    throw boardError(409, "Via 规则写入失败，已回滚");
  return after;
}
