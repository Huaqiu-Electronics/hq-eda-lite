/** Cadence audit/stackup.txt — real ETCH subclass names when BRD ETCH table absent. */

import fs from "node:fs";
import path from "node:path";

export type AuditStackupLayer = {
  name: string;
  layerType: "signal" | "plane";
};

/**
 * Parse sibling audit/stackup.txt (Cadence LAYER_TYPE export).
 * Returns copper rows in file order; empty when missing/unreadable.
 */
export function loadAuditStackup(brdPath: string): {
  layers: AuditStackupLayer[];
  note: string;
} {
  const stackPath = path.join(path.dirname(path.resolve(brdPath)), "audit", "stackup.txt");
  if (!fs.existsSync(stackPath)) {
    return { layers: [], note: "audit stackup：无 stackup.txt" };
  }
  let text = "";
  try {
    text = fs.readFileSync(stackPath, "utf8");
  } catch (e) {
    return {
      layers: [],
      note: `audit stackup：读失败（${e instanceof Error ? e.message : String(e)}）`,
    };
  }
  const layers: AuditStackupLayer[] = [];
  for (const line of text.split(/\r?\n/)) {
    // S!000003!LY2_GND!YES!PLANE!
    if (!/^S!/i.test(line)) continue;
    const parts = line.split("!");
    if (parts.length < 5) continue;
    const name = (parts[2] || "").trim();
    const conductor = (parts[3] || "").trim().toUpperCase();
    const typ = (parts[4] || "").trim().toUpperCase();
    if (conductor !== "YES" || !name) continue;
    if (typ !== "CONDUCTOR" && typ !== "PLANE") continue;
    layers.push({
      name,
      layerType: typ === "PLANE" ? "plane" : "signal",
    });
  }
  return {
    layers,
    note: layers.length
      ? `audit stackup：${layers.map((l) => `${l.name}:${l.layerType}`).join("/")}`
      : "audit stackup：无导体行",
  };
}
