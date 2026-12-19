/** SYMBOL→PIN→NET for 17.x (AllegroPinLinks.cpp essentials). */

import { u32 } from "./buf.js";
import type { AllegroComp, AllegroNet } from "./types.js";
import { AllegroImportError } from "./types.js";

export function readPinLinks17(
  data: Buffer,
  nets: AllegroNet[],
  comps: AllegroComp[],
  pinKeyOff: Map<number, number>,
  names: Map<number, string>,
  ownerPins: Map<number, Map<string, number>>,
): Map<number, Map<number, string>> {
  const netNames = new Map<number, string>();
  for (const net of nets) netNames.set(net.key, net.name);

  const branches = new Map<number, string>();
  const ambiguous = new Set<number>();
  for (let at = 0; at + 24 <= data.length; at += 4) {
    if (u32(data, at) !== 0x04) continue;
    const branchKey = u32(data, at + 4);
    const netKey = u32(data, at + 12);
    const name = netNames.get(netKey);
    if (branchKey === 0 || !name) continue;
    if (ambiguous.has(branchKey)) continue;
    const prev = branches.get(branchKey);
    if (prev !== undefined && prev !== name) {
      ambiguous.add(branchKey);
      branches.delete(branchKey);
      continue;
    }
    branches.set(branchKey, name);
  }

  const definitions = new Map<number, number>();
  for (const comp of comps) {
    if (comp.key && comp.definitionKey) definitions.set(comp.key, comp.definitionKey);
  }

  const result = new Map<number, Map<number, string>>();

  for (let at = 0; at + 40 <= data.length; at += 4) {
    const type = u32(data, at);
    if ((type & 0xff) !== 0x32 || ((type >>> 8) & 0xff) > 2 || ((type >>> 16) & 0x7fff) > 0x20) {
      continue;
    }
    const branch = branches.get(u32(data, at + 12));
    if (!branch) continue;
    let pin = u32(data, at + 36);
    const instance = u32(data, at + 28);
    const members = ownerPins.get(instance);
    if (!members) continue;
    if (![...members.values()].includes(pin)) {
      const num = names.get(pin)?.trim();
      if (num) pin = members.get(num) ?? pin;
    }
    if (!pin || !pinKeyOff.has(pin)) continue;
    if (![...members.values()].includes(pin)) continue;
    const off = pinKeyOff.get(pin)!;
    if (off < 4 || off + 16 > data.length || u32(data, off) !== pin) continue;
    // 17.x PIN+16 不是封装定义键（23/14/02/44 上与 COMP definitionKey 重合数为 0）。
    // 归属只认已验证的 SYMBOL 成员链 ownerPins；勿再用 PIN+16==定义 拒链。
    if (!definitions.has(instance)) continue;

    let instMap = result.get(instance);
    if (!instMap) {
      instMap = new Map();
      result.set(instance, instMap);
    }
    const prev = instMap.get(pin);
    if (prev !== undefined && prev !== branch) {
      throw new AllegroImportError(
        `17.x 实例 ${instance} PIN ${pin} 网络冲突：${prev} / ${branch}`,
      );
    }
    instMap.set(pin, branch);
  }
  return result;
}