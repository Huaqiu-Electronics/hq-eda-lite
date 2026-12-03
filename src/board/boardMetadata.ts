import type { ProjectTables } from "../../orm";
import { footprintViaId } from "./footprintVias";
import { resolveQualifiedViaPadstacks } from "./viaPadstacks";

export function listBoardMetadata(project: Pick<ProjectTables, "rows">) {
  const nets = project.rows("constraint_net").map((r) => ({
    id: r.id,
    name: r.netname,
  }));
  const viaPadstacks = resolveQualifiedViaPadstacks(project).map((q) => ({
    id: q.id,
    name: q.name,
    fromLayer: q.fromLayer,
    toLayer: q.toLayer,
    padDiameter: q.padDbu / 1e6,
    drillDiameter: q.drillDbu / 1e6,
    blindBuried: q.blindBuried,
  }));
  const symbolSet = new Set(project.rows("symbol_def").map((r) => r.id));
  const nodes = project.rows("object_node");
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const nodeByObj = new Map(nodes.map((n) => [n.object_id, n]));
  const pinCountBySymbol = new Map<string, number>();
  for (const pinDef of project.rows("symbol_pin_def")) {
    if (footprintViaId(pinDef)) continue;
    let cur = nodeByObj.get(pinDef.id);
    const visited = new Set<string>();
    while (cur && !visited.has(cur.id)) {
      visited.add(cur.id);
      const parent = nodeById.get(cur.parent_node_id);
      if (!parent) break;
      if (symbolSet.has(parent.object_id)) {
        pinCountBySymbol.set(
          parent.object_id,
          (pinCountBySymbol.get(parent.object_id) ?? 0) + 1,
        );
        break;
      }
      cur = parent;
    }
  }
  const symbols = project.rows("symbol_def").map((r) => ({
    id: r.id,
    name: r.footprint_name || r.package_name || "",
    packageName: r.package_name || r.footprint_name || "",
    pinCount: pinCountBySymbol.get(r.id) ?? 0,
  }));
  return { nets, viaPadstacks, symbols };
}
